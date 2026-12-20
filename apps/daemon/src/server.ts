import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, watch, type FSWatcher } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';
import {
  autonomyLevelToPermissionMode,
  defineModule,
  DriverIdSchema,
  parseAutonomyLevel,
  PermissionModeSchema,
  permissionModeToAutonomyLevel,
  type DriverId,
  type GoodVibesModule,
  type PermissionMode,
  type ProjectRecord,
  type SessionRecord,
} from '@goodvibes/contracts';
import { AcpAgentDriver, type AcpRunnerCeilingTask } from '@goodvibes/driver-acp';
import { AntigravityAgentDriver } from '@goodvibes/driver-antigravity';
import { ClaudeCodeAgentDriver } from '@goodvibes/driver-claude-code';
import { CodexAgentDriver } from '@goodvibes/driver-codex';
import {
  assertProviderDriverCompatible,
  DriverRegistry,
  HarnessProviderService,
  type AgentDriver,
} from '@goodvibes/driver-core';
import { MuseAgentDriver } from '@goodvibes/driver-muse';
import {
  NativeAgentDriver,
  type ContextEditEntry,
  type DecisionRouterTier,
  type NativeDriverSession,
} from '@goodvibes/driver-native';
import { OpenCodeAgentDriver } from '@goodvibes/driver-opencode';
import {
  createFleetModule,
  detectObservedExternalProcesses,
  FleetCoordinator,
} from '@goodvibes/fleet';
import {
  createForgeGitHubModule,
  GitHubForgeService,
  GitHubWebhookDeduplicator,
} from '@goodvibes/forge-github';
import { HOSTED_BASE_URL, SqliteDecisionLog } from '@goodvibes/judgment';
import {
  acquireHomeSingleWriterLock,
  EventSink,
  KernelWsHub,
  ModuleRegistry,
  SessionEngine,
  sweepStaleWebSocketOutboxes,
  type HeldHomeLock,
} from '@goodvibes/kernel';
import { formatFailingCheckSummary } from '@goodvibes/mod-ci-watch';
import { assertNoRawSecretInReplica, classifyConfigPath, isEffectivelyRevoked } from '@goodvibes/mod-cluster';
import type { ContractWorktreeProvisioner } from '@goodvibes/mod-contracts';
import { TurnInjectionHistory } from '@goodvibes/mod-knowledge';
import { CardMaterialRedactor } from '@goodvibes/mod-payments';
import type { RelayReachabilityController } from '@goodvibes/mod-remote-access';
import type { SkillsIndexDeltaTracker } from '@goodvibes/mod-skills';
import {
  createProtectedSourceOwner,
  ExposureTracker,
  isDriverAllowedByManagedPolicy,
  loadAllActiveCalibrationRecords,
  loadManagedPolicy,
  parseManagedPolicyObject,
  PolicyGate,
  stripCalibratedBands,
  type GateCalibrationRecord,
  type ManagedPolicy,
} from '@goodvibes/policy';
import { createPreviewModule, PreviewRegistry } from '@goodvibes/preview';
import { createPtyModule, PtyManager, type PtyAccessContext } from '@goodvibes/pty';
import { redactExportText, redactLocalText, redactValue } from '@goodvibes/redaction';
import {
  assertSafeServiceBaseUrl,
  assertSafeWorkspaceDir,
  buildSanitizedEnv,
  chmodPrivateFile,
  createContainedKeychainRunner,
  ensurePrivateDir,
  hasOsContainmentBackend,
  runContained,
  verifyHomeCustody,
  writeFileAtomic,
} from '@goodvibes/sandbox';
import { createSecretsModule, EncryptedSecretsStore } from '@goodvibes/secrets';
import {
  createHttpEmbeddingProvider,
  HASHED_EMBEDDING_PROVIDER,
  McpToolPinStore,
  stopAllBackgroundProcesses,
  ToolRegistry,
  type CodeIndexReindexScheduler,
  type CodeIndexStore,
  type createUniversalHttpMcpHandler,
  type EmbeddingProvider,
} from '@goodvibes/tools-core';
import {
  buildHardenedGitArgs,
  buildHardenedGitEnv,
  createVcsGitModule,
  createWorktree,
  DEFAULT_CHECKPOINT_ROLLBACK_TURNS,
  diffWorktree,
  getGitStatus,
  isMarkedProductWorktree,
  listWorktrees,
  mergeWorktreeBranch,
  pruneOrphanManagedWorktrees,
  removeManagedWorktree,
  type RollbackSyncResult,
} from '@goodvibes/vcs-git';
import {
  authorizePrincipalSessionScope,
  bindDualStackLoopbackCallbackServer,
  buildDefaultExportRedactionContext,
  buildFleetReadFilterForPrincipal,
  createDaemonAuthManager,
  createSessionScopeLookup,
  createWorkspaceContainmentTools,
  deleteSessionCeiling,
  isLoopbackHostName,
  isRestrictedDevicePrincipal,
  isValidWildcardOriginPattern,
  LOCAL_EMBEDDINGS_KEY_BINDING_SETTING,
  LOCAL_EMBEDDINGS_REPLICATED_SETTING,
  ownBrowserOrigins,
  reclampAllSessionCeilingsForLiveGlobal,
  requestOriginStorage,
  requestPrincipalStorage,
  requestRelayedStorage,
  requestTransportStorage,
  withKeyedLock,
  type DaemonAuthManager,
  type SessionScopeLookup,
  type WsData,
} from './auth-principals.ts';
import { DaemonAutoUpdater } from './auto-updater.ts';
import { BootRollbackCoordinator, BootRollbackTriggeredError, type RollbackTargetFile } from './boot-rollback.ts';
import type {
  ActiveDriverSessionEntry,
  ActiveMcpToolCallContext,
  ActiveSubscriptionFlow,
  DaemonContext,
  DaemonLiveServices,
  DaemonOptions,
  ManagedPolicySummary,
  McpClientEntry,
  OptInModuleEntry,
  PendingMcpOAuthFlow,
  PendingPhoneCommandRecord,
  PhoneCommandResultRecord,
  RunningDaemon,
} from './daemon-context.ts';
import { createDaemonHttpRouter } from './http-router.ts';
import {
  createDaemonJudgmentTools,
  isAllowedDecisionSecretKey,
  isAllowedEmbeddingsSecretKey,
} from './judgment-wiring.ts';
import { createDaemonMcpManager } from './mcp-manager.ts';
import { createDefaultOptInCatalog } from './opt-in-catalog.ts';
import { PhoneCommandStore } from './phone-command-store.ts';
import { DaemonPluginHost } from './plugin-loader.ts';
import type { PreviewTunnelSession } from './preview-tunnel.ts';
import { createDaemonRelayManager } from './relay-reachability.ts';
import { registerProviderRpcs } from './rpc-providers.ts';
import { registerSessionRpcs } from './rpc-sessions.ts';
import { registerSystemRpcs } from './rpc-system.ts';
import { createDaemonTurnPipeline } from './turn-pipeline.ts';

export {
  bindDualStackLoopbackCallbackServer,
  isValidWildcardOriginPattern,
  ownBrowserOrigins,
};
export type { DaemonOptions, OptInModuleEntry, RunningDaemon };

const DAEMON_VERSION: string = (() => {
  try {
    const pkg = JSON.parse(readFileSync(resolve(import.meta.dir, '../package.json'), 'utf8')) as { version?: unknown };
    if (typeof pkg.version === 'string' && pkg.version.trim()) return pkg.version.trim();
  } catch {
    // fallback if bundled standalone
  }
  return '4.0.0';
})();

function resolveDefaultRollbackTargets(options: DaemonOptions): readonly RollbackTargetFile[] | undefined {
  if (options.rollbackTargets !== undefined) return options.rollbackTargets;
  if (options.autoUpdate?.binaryPath) {
    return [{ label: basename(options.autoUpdate.binaryPath), path: options.autoUpdate.binaryPath }];
  }
  const execBase = basename(process.execPath).toLowerCase();
  if (execBase && !execBase.startsWith('bun') && !execBase.startsWith('node')) {
    return [{ label: execBase, path: process.execPath }];
  }
  return undefined;
}

/** Resolve the canonical GoodVibes v4 state directory (`GOODVIBES_HOME` or `~/.goodvibes/v4`). */
export function resolveGoodVibesV4Home(): string {
  return process.env['GOODVIBES_HOME'] ?? join(homedir(), '.goodvibes', 'v4');
}

/** Backwards-compatible alias for `resolveGoodVibesV4Home`. */
export const resolveGoodVibesNextHome = resolveGoodVibesV4Home;

const MIN_EXPLICIT_DAEMON_TOKEN_LENGTH = 12;

function validateExplicitDaemonToken(raw: string): string {
  if (raw.trim() !== raw || raw.length === 0) {
    throw new Error('Invalid daemon token: token must be non-empty and must not contain leading or trailing whitespace.');
  }
  if (/[\s\p{Cc}]/u.test(raw)) {
    throw new Error('Invalid daemon token: token must not contain whitespace or control characters.');
  }
  if (raw.length < MIN_EXPLICIT_DAEMON_TOKEN_LENGTH) {
    throw new Error(`Invalid daemon token: token must be at least ${MIN_EXPLICIT_DAEMON_TOKEN_LENGTH} characters long.`);
  }
  if (new Set(raw).size < 2) {
    throw new Error('Invalid daemon token: token is too weak (repeated single character).');
  }
  return raw;
}

export async function startDaemon(options: DaemonOptions = {}): Promise<RunningDaemon> {
  const token = options.token !== undefined
    ? validateExplicitDaemonToken(options.token)
    : randomBytes(24).toString('hex');
  const host = options.host ?? '127.0.0.1';
  const requestedPort = options.port ?? 4878;
  const clockNow = options.now ?? Date.now;
  // Fail-closed OS-native ManagedPolicy load: throws ManagedPolicyError on malformed/unknown-key policy files.
  const managedPolicy: ManagedPolicy | null =
    options.managedPolicy !== undefined
      ? (options.managedPolicy === null ? null : parseManagedPolicyObject(options.managedPolicy))
      : options.managedPolicyPath !== undefined
        ? loadManagedPolicy({ policyPath: options.managedPolicyPath })
        : loadManagedPolicy();
  const allowThirdPartyPlugins = managedPolicy?.limits?.allowThirdPartyPlugins !== false;
  if (managedPolicy?.limits?.allowRemoteAccess === false && !isLoopbackHostName(host)) {
    throw new Error(
      `Managed policy (${managedPolicy.organization}) prohibits remote access; refusing non-loopback bind host "${host}".`,
    );
  }
  const hasOsContainment = (): boolean => hasOsContainmentBackend();
  const assertDriverAllowedByManagedPolicy = (driverId: DriverId): void => {
    if (!isDriverAllowedByManagedPolicy(driverId, managedPolicy)) {
      const allowedList = managedPolicy?.limits?.allowedDrivers?.join(', ') ?? 'none';
      throw new Error(
        `Managed policy (${managedPolicy!.organization}) prohibits driver "${driverId}" (allowed drivers: ${allowedList}).`,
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
  const dataDir = options.dataDir ?? resolveGoodVibesV4Home();
  const custodyRefusal = verifyHomeCustody(dataDir);
  if (custodyRefusal) {
    throw new Error(custodyRefusal);
  }
  ensurePrivateDir(dataDir);
  const postCreateCustodyRefusal = verifyHomeCustody(dataDir);
  if (postCreateCustodyRefusal) {
    throw new Error(postCreateCustodyRefusal);
  }

  const dbPath = options.dbPath ?? join(dataDir, 'goodvibes.db');

  sweepStaleWebSocketOutboxes();

  let homeLock: HeldHomeLock | null = null;
  if (options.enforceSingleWriter !== false && dbPath !== ':memory:') {
    homeLock = acquireHomeSingleWriterLock(dataDir);
  }

  let sinkCleanupRef: EventSink | null = null;
  let secretsCleanupRef: EncryptedSecretsStore | null = null;
  let decisionLogCleanupRef: SqliteDecisionLog | null = null;
  let engineRef: SessionEngine | null = null;
  let hubCleanupRef: KernelWsHub | null = null;
  let registryCleanupRef: ModuleRegistry | null = null;
  const relayReachabilityCleanupRef: { current: RelayReachabilityController | null } = { current: null };
  let settingSubscribersCleanupRef: Map<string, Set<(newValue: unknown) => void>> | null = null;
  let unsubRuntimeCleanupRef: (() => void) | null = null;
  let autoUpdaterCleanupRef: DaemonAutoUpdater | null = null;
  let browserSessionSweepCleanupRef: ReturnType<typeof setInterval> | null = null;
  let calibrationWatcherCleanupRef: FSWatcher | null = null;
  let serverCleanupRef: ReturnType<typeof Bun.serve<WsData>> | null = null;
  let mcpClientsCleanupRef: Map<string, McpClientEntry> | null = null;
  let universalHttpMcpCleanupRef: ReturnType<typeof createUniversalHttpMcpHandler> | null = null;
  let driversCleanupRef: DriverRegistry | null = null;
  let authCleanupRef: DaemonAuthManager | null = null;
  let activeDriverSessionsCleanupRef: Map<string, ActiveDriverSessionEntry> | null = null;
  let activePreviewTunnelsCleanupRef: Set<PreviewTunnelSession> | null = null;
  let pendingPhoneCommandsCleanupRef: Map<string, PendingPhoneCommandRecord> | null = null;
  let codeIndexSchedulersCleanupRef: Map<string, CodeIndexReindexScheduler> | null = null;
  let codeIndexStoresCleanupRef: Map<string, CodeIndexStore> | null = null;
  const activeSubscriptionFlows = new Map<string, ActiveSubscriptionFlow>();
  const drainingSubscriptionServers = new Map<string, NonNullable<ActiveSubscriptionFlow['callbackServers']>>();

  const stopDrainingSubscriptionServers = (flowId: string): void => {
    const draining = drainingSubscriptionServers.get(flowId);
    if (!draining) return;
    drainingSubscriptionServers.delete(flowId);
    for (const srv of draining) {
      try { srv.stop(true); } catch { /* ignore */ }
    }
  };

  const cleanupSubscriptionFlow = (flowId: string, opts?: { readonly graceful?: boolean | undefined }): void => {
    const f = activeSubscriptionFlows.get(flowId);
    if (!f) {
      stopDrainingSubscriptionServers(flowId);
      return;
    }
    if (f.timeoutTimer) {
      clearTimeout(f.timeoutTimer);
      f.timeoutTimer = undefined;
    }
    if (f.callbackStopTimer) {
      clearTimeout(f.callbackStopTimer);
      f.callbackStopTimer = undefined;
    }
    if (!opts?.graceful) {
      // Stop any servers that were still waiting inside a 250ms graceful drain timer so fixed ports (e.g. 1455) never leak
      stopDrainingSubscriptionServers(flowId);
    }
    const servers = f.callbackServers;
    if (servers && servers.length > 0) {
      f.callbackServers = undefined;
      f.localCallbackListening = false;
      if (opts?.graceful) {
        drainingSubscriptionServers.set(flowId, servers);
        // Let Bun.serve finish flushing the HTTP 200/400 HTML response to the browser BEFORE closing sockets
        const drainTimer = setTimeout(() => {
          for (const srv of servers) {
            try { srv.stop(false); } catch { /* ignore */ }
          }
          const forceTimer = setTimeout(() => {
            if (drainingSubscriptionServers.get(flowId) === servers) {
              drainingSubscriptionServers.delete(flowId);
            }
            for (const srv of servers) {
              try { srv.stop(true); } catch { /* ignore */ }
            }
          }, 2_000);
          (forceTimer as unknown as { unref?: () => void }).unref?.();
        }, 250);
        (drainTimer as unknown as { unref?: () => void }).unref?.();
        f.callbackStopTimer = drainTimer;
      } else {
        for (const srv of servers) {
          try { srv.stop(true); } catch { /* ignore */ }
        }
      }
    }
  };

  let nativeDriverCleanupRef: NativeAgentDriver | undefined;
  let claudeDriverCleanupRef: ClaudeCodeAgentDriver | undefined;
  let pluginHostCleanupRef: DaemonPluginHost | undefined;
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
    ciWatchService: null,
    watchersRegistry: null,
    ownerProfileStore: null,
    powerManager: null,
    activeBrowserHandle: null,
    activePaymentsHandle: null,
    currentJudgmentPort: undefined,
    currentDecisionTarget: undefined,
    hub: null,
    daemonStopped: false,
    activeTurnCount: 0,
    mcpConfigGeneration: 0,
  };

  try {
    const bootRollback = new BootRollbackCoordinator({
      dataDir,
      currentVersion: DAEMON_VERSION,
      targets: resolveDefaultRollbackTargets(options),
    });
    if (dbPath !== ':memory:') {
      let bootAttempt: ReturnType<BootRollbackCoordinator['recordBootAttemptAndCheckRollback']> | undefined;
      try {
        bootAttempt = bootRollback.recordBootAttemptAndCheckRollback();
      } catch (rollbackErr) {
        if (rollbackErr instanceof BootRollbackTriggeredError) throw rollbackErr;
        // Handle unexpected rollback filesystem errors (e.g. EACCES/EROFS) gracefully so boot is never persistently denied
        console.warn(
          `[goodvibes-daemon] Boot rollback check encountered a non-fatal error; continuing startup: ${rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)}`,
        );
      }
      if (bootAttempt?.rolledBack) {
        throw new BootRollbackTriggeredError(bootAttempt);
      }
    }

    const secrets = await EncryptedSecretsStore.open(dataDir, {
      keychainRunner: createContainedKeychainRunner(),
      ...(options.keyStorage !== undefined ? { keyStorage: options.keyStorage } : {}),
    });
    secretsCleanupRef = secrets;
    const sink = new EventSink(dbPath);
    sinkCleanupRef = sink;
    // Recover any sessions/outbox rows left stuck from an unclean prior crash (scrubbing split-chunk secrets)
    sink.recoverInterruptedWork(secrets.allSecretValuesForRedaction());
    const sharedCardRedactor = new CardMaterialRedactor();
    const secretValuesProvider = (): readonly string[] => [
      ...secrets.allSecretValuesForRedaction(),
      ...sharedCardRedactor.allLiveSecretValues(),
      ...(live.activePaymentsHandle && live.activePaymentsHandle.redactor !== sharedCardRedactor
        ? live.activePaymentsHandle.redactor.allLiveSecretValues()
        : []),
    ];
    const exposure = new ExposureTracker({
      loadAll: () => sink.listExposures(),
      save: (sessionId, entry) => sink.saveExposure(sessionId, entry),
      deleteSession: (sessionId) => sink.clearSessionExposure(sessionId),
    });
    const decisionsDbPath = join(dataDir, 'decisions.db');
    const decisionLog = new SqliteDecisionLog(decisionsDbPath);
    chmodPrivateFile(decisionsDbPath);
    chmodPrivateFile(`${decisionsDbPath}-wal`);
    chmodPrivateFile(`${decisionsDbPath}-shm`);
    decisionLogCleanupRef = decisionLog;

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
        const calWatcher = watch(dataDir, (_eventType, filename) => {
          if (live.daemonStopped || sink.isClosed()) return;
          const name = typeof filename === 'string' ? filename : '';
          if (!name || name === 'calibration.json' || name === 'gate-calibration.json') {
            void reloadCalibrationIfDiskChanged().catch(() => {});
          }
        });
        calWatcher.on('error', () => {
          // Ignore transient fs.watch errors (e.g. ENOSPC / unmount) instead of crashing the daemon
        });
        (calWatcher as unknown as { unref?: () => void }).unref?.();
        calibrationWatcherCleanupRef = calWatcher;
      } catch {
        // Best-effort fs.watch; `decision.calibration` and `calibration.reload` still perform on-demand mtime reload
      }
    }
    const pausedFleetSessions = new Set<string>();
    const engine = new SessionEngine(sink, policy, {
      isSessionPaused: (sessionId) => pausedFleetSessions.has(sessionId),
    });
    engineRef = engine;
    engine.setSecretValuesProvider(secretValuesProvider);
    engine.setJudgmentPortProvider(() => live.currentJudgmentPort);

    engine.setDriftTightenedProvider(() => computeDecisionDrift(100).driftTightened);
    engine.setApprovalTruthCallback(({ decisionId, approved }) => {
      if (!decisionId) return;
      decisionLog.attach(decisionId, {
        kind: 'action',
        action: approved ? 'owner:approved' : 'owner:denied',
      });
    });

    const tools = new ToolRegistry();
    const registeredOutboxKinds = new Set<string>();
    const registeredModuleHttpRoutes = new Set<string>();
    const registry = new ModuleRegistry(sink, {
      toolBridge: {
        hasTool: (name) => tools.get(name) !== undefined,
        registerTool: (tool) => tools.registerModuleTool(tool),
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
        hasRoute: (method, path) => registeredModuleHttpRoutes.has(`${method} ${path}`),
        registerRoute: (route) => {
          registeredModuleHttpRoutes.add(`${route.method} ${route.path}`);
        },
        unregisterRoute: (method, path) => {
          registeredModuleHttpRoutes.delete(`${method} ${path}`);
        },
      },
    });
    registryCleanupRef = registry;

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
    const getTurnInjectionHistory = (): TurnInjectionHistory => {
      if (live.knowledgeStore || live.memoryHandle || hasPersistedTurnInjectionsTable()) {
        if (!persistentTurnInjectionHistory) {
          persistentTurnInjectionHistory = new TurnInjectionHistory(sink.db);
        }
        return persistentTurnInjectionHistory;
      }
      if (!inMemoryTurnInjectionHistory) {
        inMemoryTurnInjectionHistory = new TurnInjectionHistory(null);
      }
      return inMemoryTurnInjectionHistory;
    };
    const sessionCwdCache = new Map<string, string>();
    const githubWebhookDeduplicator = new GitHubWebhookDeduplicator();
    const activeRemotePowerIds = new Map<string, string>();
    const activeSchedulePowerIds = new Map<string, string>();
    const activeClusterPowerIds = new Map<string, string>();
    const pendingContextEdits = new Map<string, ContextEditEntry[]>();
    const activeMcpToolCallStorage = new AsyncLocalStorage<ActiveMcpToolCallContext>();
    const turnVirtualModelOverridesStorage = new AsyncLocalStorage<{
      readonly fallbackModels?: readonly string[] | undefined;
      readonly tierModels?: Partial<Record<DecisionRouterTier, string>> | undefined;
    }>();
    const pendingMcpOAuthFlows = new Map<string, PendingMcpOAuthFlow>();
    const phoneCommandStore = new PhoneCommandStore(sink.db, clockNow);
    const pendingPhoneCommands = new Map<string, PendingPhoneCommandRecord>();
    pendingPhoneCommandsCleanupRef = pendingPhoneCommands;
    const phoneCommandResults: PhoneCommandResultRecord[] = [];
    const failedBootModules = new Map<string, string>();
    const activePreviewTunnels = new Set<PreviewTunnelSession>();
    activePreviewTunnelsCleanupRef = activePreviewTunnels;
    const activeTurnPowerReasons = new Map<string, string>();
    const activeDriverSessions = new Map<string, ActiveDriverSessionEntry>();
    activeDriverSessionsCleanupRef = activeDriverSessions;
    const delegatedChildSessions = new Set<string>();
    const delegationDepth = new Map<string, number>();
    const triggerOriginSessions = new Set<string>();
    const activeTriggerSlotSessions = new Set<string>();

    // Durably persist trigger-origin provenance, delegated-child status, and delegation depth
    // across daemon restarts so unattended policy profiles, trigger re-entry guards, and
    // MAX_DELEGATE_DEPTH cannot be downgraded or reset by a restart.
    sink.db.exec(`
      CREATE TABLE IF NOT EXISTS daemon_session_provenance (
        session_id TEXT PRIMARY KEY,
        is_trigger_origin INTEGER NOT NULL DEFAULT 0,
        is_delegated_child INTEGER NOT NULL DEFAULT 0,
        delegation_depth INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
    `);
    for (const row of sink.db.query<{
      session_id: string;
      is_trigger_origin: number;
      is_delegated_child: number;
      delegation_depth: number;
    }, []>(
      'SELECT session_id, is_trigger_origin, is_delegated_child, delegation_depth FROM daemon_session_provenance',
    ).all()) {
      const existingSess = sink.getSession(row.session_id);
      if (!existingSess) continue;
      if (row.is_trigger_origin === 1) {
        triggerOriginSessions.add(row.session_id);
      }
      if (row.delegation_depth > 0) {
        delegationDepth.set(row.session_id, row.delegation_depth);
      }
      if (
        row.is_delegated_child === 1
        && existingSess.status !== 'closed'
        && (Boolean(existingSess.activeTurnId) || sink.listQueued(row.session_id).length > 0)
      ) {
        delegatedChildSessions.add(row.session_id);
      }
    }
    const codeIndexStores = new Map<string, CodeIndexStore>();
    codeIndexStoresCleanupRef = codeIndexStores;
    const codeIndexSchedulers = new Map<string, CodeIndexReindexScheduler>();
    codeIndexSchedulersCleanupRef = codeIndexSchedulers;
    const mcpClients = new Map<string, McpClientEntry>();
    mcpClientsCleanupRef = mcpClients;
    const mcpServerLocks = new Map<string, Promise<void>>();
    const mcpPinStore = new McpToolPinStore(join(dataDir, 'mcp-tool-pins.json'));

    const getBoundPort = (): number => serverCleanupRef?.port ?? requestedPort;
    const auth = createDaemonAuthManager({
      host,
      requestedPort,
      token,
      clockNow,
      browserSessionTtlMs: options.browserSessionTtlMs ?? (12 * 60 * 60 * 1000),
      sink,
      policy,
      getHub: () => live.hub,
      getRemoteAccessService: () => live.remoteAccessService,
      getCloudflareService: () => live.cloudflareService,
      getPeerLinksStore: () => live.peerLinksStore,
      getRelayReachabilityController: () => live.relayReachabilityController,
      getBoundPort,
      isDaemonStopped: () => live.daemonStopped,
      getRedactionContext: () =>
        buildDefaultExportRedactionContext({
          secretValues: secretValuesProvider(),
          profileValues: live.ownerProfileStore?.exportMaskValues() ?? [],
        }),
    });
    authCleanupRef = auth;
    const containment = createWorkspaceContainmentTools(sink);

    const CANONICAL_EMBEDDING_PROVIDER_ORIGINS: Readonly<Record<string, string>> = {
      openai: 'https://api.openai.com',
      gemini: 'https://generativelanguage.googleapis.com',
      mistral: 'https://api.mistral.ai',
    };
    const ALLOWED_REPLICATED_EMBEDDING_ORIGINS = new Set<string>([
      'https://api.openai.com',
      'https://generativelanguage.googleapis.com',
      'https://api.mistral.ai',
      'http://127.0.0.1:11434',
      'http://localhost:11434',
    ]);
    const resolveEffectiveEmbeddingConfig = (): {
      readonly providerId: 'openai' | 'openai-compatible' | 'gemini' | 'mistral' | 'ollama';
      readonly baseUrl: string;
      readonly origin: string;
      readonly model: string;
      readonly dimensions?: number | undefined;
    } | null => {
      const rawProvider = sink.getSetting<unknown>('embeddings.provider', null);
      const rawBaseUrl = sink.getSetting<unknown>('embeddings.baseUrl', null);
      const rawModel = sink.getSetting<unknown>('embeddings.model', null);
      const rawDims = sink.getSetting<unknown>('embeddings.dimensions', null);
      const providerId =
        rawProvider === 'openai'
        || rawProvider === 'openai-compatible'
        || rawProvider === 'gemini'
        || rawProvider === 'mistral'
        || rawProvider === 'ollama'
          ? rawProvider
          : typeof rawBaseUrl === 'string' && rawBaseUrl.trim().length > 0
            ? 'openai-compatible'
            : undefined;
      const model = typeof rawModel === 'string' && rawModel.trim().length > 0 ? rawModel.trim() : undefined;
      const candidateBaseUrl =
        typeof rawBaseUrl === 'string' && rawBaseUrl.trim().length > 0
          ? rawBaseUrl.trim()
          : providerId === 'openai'
            ? 'https://api.openai.com/v1'
            : providerId === 'mistral'
              ? 'https://api.mistral.ai/v1'
              : providerId === 'gemini'
                ? 'https://generativelanguage.googleapis.com'
                : providerId === 'ollama'
                  ? 'http://127.0.0.1:11434'
                  : undefined;
      if (!providerId || !candidateBaseUrl || !model) {
        return null;
      }
      let safeBaseUrl: string;
      let origin: string;
      try {
        safeBaseUrl = assertSafeServiceBaseUrl(candidateBaseUrl, 'embeddings.baseUrl');
        origin = new URL(safeBaseUrl).origin;
      } catch {
        return null;
      }
      const dimensions = typeof rawDims === 'number' && Number.isInteger(rawDims) && rawDims > 0 ? rawDims : undefined;
      return { providerId, baseUrl: safeBaseUrl, origin, model, ...(dimensions !== undefined ? { dimensions } : {}) };
    };

    const buildEmbeddingProviderWithApiKey = (
      cfg: ReturnType<typeof resolveEffectiveEmbeddingConfig>,
      apiKey: string | undefined,
    ): EmbeddingProvider => {
      if (!cfg) {
        return HASHED_EMBEDDING_PROVIDER;
      }
      return createHttpEmbeddingProvider({
        id: cfg.providerId,
        baseUrl: cfg.baseUrl,
        model: cfg.model,
        ...(apiKey ? { apiKey } : {}),
        ...(cfg.dimensions !== undefined ? { dimensions: cfg.dimensions } : {}),
      });
    };

    const resolveBoundEmbeddingsApiKey = (
      cfg: NonNullable<ReturnType<typeof resolveEffectiveEmbeddingConfig>>,
      explicitKey: string | undefined,
      providerVaultKey: string | undefined,
    ): string | undefined => {
      // Never forward any API key to local Ollama endpoints.
      if (cfg.providerId === 'ollama') {
        return undefined;
      }
      const isHttps = (() => {
        try {
          return new URL(cfg.baseUrl).protocol === 'https:';
        } catch {
          return false;
        }
      })();
      const fromCluster = sink.getSetting<boolean>(LOCAL_EMBEDDINGS_REPLICATED_SETTING, false) === true;
      const allowInsecureHttp = !fromCluster
        && sink.getSetting<boolean>('embeddings.allowInsecureHttpApiKey', false) === true;

      if (explicitKey) {
        const canonicalOrigin = CANONICAL_EMBEDDING_PROVIDER_ORIGINS[cfg.providerId];
        const canonicalMatch = canonicalOrigin === undefined || cfg.origin === canonicalOrigin;
        const explicitOriginBind = sink.getSetting<unknown>('embeddings.apiKeyOrigin', null);
        const explicitProviderBind = sink.getSetting<unknown>('embeddings.apiKeyProvider', null);
        const matchesExplicitOrigin =
          typeof explicitOriginBind !== 'string' || !explicitOriginBind.trim()
            ? true
            : explicitOriginBind.trim() === cfg.origin;
        const matchesExplicitProvider =
          typeof explicitProviderBind !== 'string' || !explicitProviderBind.trim()
            ? true
            : explicitProviderBind.trim() === cfg.providerId;

        if ((isHttps || allowInsecureHttp) && canonicalMatch && matchesExplicitOrigin && matchesExplicitProvider) {
          const keyHash = createHash('sha256').update(explicitKey).digest('hex').slice(0, 16);
          const storedBinding = sink.getSetting<unknown>(LOCAL_EMBEDDINGS_KEY_BINDING_SETTING, null);
          const binding =
            storedBinding && typeof storedBinding === 'object' && !Array.isArray(storedBinding)
              ? (storedBinding as { providerId?: unknown; origin?: unknown; keyHash?: unknown })
              : undefined;
          const bindingMatchesCurrent = Boolean(
            binding
            && binding.keyHash === keyHash
            && binding.providerId === cfg.providerId
            && binding.origin === cfg.origin,
          );
          const hasExplicitPin =
            (typeof explicitOriginBind === 'string' && explicitOriginBind.trim().length > 0)
            || (typeof explicitProviderBind === 'string' && explicitProviderBind.trim().length > 0);
          if (fromCluster) {
            // Cluster config replication may NEVER redirect EMBEDDINGS_API_KEY to a new origin/provider.
            if (bindingMatchesCurrent) {
              return explicitKey;
            }
          } else if (bindingMatchesCurrent || hasExplicitPin) {
            if (!bindingMatchesCurrent && !sink.isClosed()) {
              sink.setSetting(LOCAL_EMBEDDINGS_KEY_BINDING_SETTING, {
                providerId: cfg.providerId,
                origin: cfg.origin,
                keyHash,
              });
            }
            return explicitKey;
          } else if (!binding || binding.keyHash !== keyHash) {
            // First local use (or newly rotated key): bind this key hash to the locally configured provider+origin.
            if (!sink.isClosed()) {
              sink.setSetting(LOCAL_EMBEDDINGS_KEY_BINDING_SETTING, {
                providerId: cfg.providerId,
                origin: cfg.origin,
                keyHash,
              });
            }
            return explicitKey;
          }
          // Existing local key hash is bound to a different provider/origin: do NOT leak it here.
        }
      }
      return providerVaultKey;
    };

    const resolveEmbeddingProvider = (): EmbeddingProvider => {
      const cfg = resolveEffectiveEmbeddingConfig();
      if (!cfg) return HASHED_EMBEDDING_PROVIDER;
      // Bind default provider API keys (OPENAI/GEMINI/MISTRAL) strictly to their canonical origins
      // and bind EMBEDDINGS_API_KEY / embeddings.apiKey strictly to its locally configured provider/origin.
      const canonicalOrigin = CANONICAL_EMBEDDING_PROVIDER_ORIGINS[cfg.providerId];
      const allowProviderVaultKey = canonicalOrigin !== undefined && cfg.origin === canonicalOrigin;
      const explicitKey =
        secrets.resolveRef('EMBEDDINGS_API_KEY')
        ?? secrets.resolveRef('embeddings.apiKey');
      const providerVaultKey =
        (allowProviderVaultKey && cfg.providerId === 'openai' ? secrets.resolveRef('OPENAI_API_KEY') : undefined)
        ?? (allowProviderVaultKey && cfg.providerId === 'gemini' ? secrets.resolveRef('GEMINI_API_KEY') : undefined)
        ?? (allowProviderVaultKey && cfg.providerId === 'mistral' ? secrets.resolveRef('MISTRAL_API_KEY') : undefined);
      const apiKey = resolveBoundEmbeddingsApiKey(cfg, explicitKey, providerVaultKey);
      return buildEmbeddingProviderWithApiKey(cfg, apiKey);
    };

    const resolveEmbeddingProviderAsync = async (): Promise<EmbeddingProvider> => {
      const cfg = resolveEffectiveEmbeddingConfig();
      if (!cfg) return HASHED_EMBEDDING_PROVIDER;
      const canonicalOrigin = CANONICAL_EMBEDDING_PROVIDER_ORIGINS[cfg.providerId];
      const allowProviderVaultKey = canonicalOrigin !== undefined && cfg.origin === canonicalOrigin;
      const explicitKey =
        (await secrets.resolveRefAsync('EMBEDDINGS_API_KEY').catch(() => undefined))
        ?? (await secrets.resolveRefAsync('embeddings.apiKey').catch(() => undefined));
      const providerVaultKey =
        (allowProviderVaultKey && cfg.providerId === 'openai' ? await secrets.resolveRefAsync('OPENAI_API_KEY').catch(() => undefined) : undefined)
        ?? (allowProviderVaultKey && cfg.providerId === 'gemini' ? await secrets.resolveRefAsync('GEMINI_API_KEY').catch(() => undefined) : undefined)
        ?? (allowProviderVaultKey && cfg.providerId === 'mistral' ? await secrets.resolveRefAsync('MISTRAL_API_KEY').catch(() => undefined) : undefined);
      const apiKey = resolveBoundEmbeddingsApiKey(cfg, explicitKey, providerVaultKey);
      return buildEmbeddingProviderWithApiKey(cfg, apiKey);
    };

    const applyEmbeddingProvider = (next: EmbeddingProvider): void => {
      try { live.memoryHandle?.store.setEmbeddingProvider(next); } catch { /* ignore */ }
      try { live.knowledgeStore?.setEmbeddingProvider(next); } catch { /* ignore */ }
      for (const store of codeIndexStores.values()) {
        try { store.embeddings.register(next, true); } catch { /* ignore */ }
      }
    };

    const refreshEmbeddingProviders = (): void => {
      applyEmbeddingProvider(resolveEmbeddingProvider());
    };

    const refreshEmbeddingProvidersAsync = async (): Promise<void> => {
      applyEmbeddingProvider(await resolveEmbeddingProviderAsync());
    };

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

    const persistSessionProvenance = (
      sessionId: string,
      patch: {
        readonly isTriggerOrigin?: boolean | undefined;
        readonly isDelegatedChild?: boolean | undefined;
        readonly delegationDepth?: number | undefined;
      },
    ): void => {
      if (live.daemonStopped || sink.isClosed()) return;
      try {
        const existing = sink.db.query<{
          is_trigger_origin: number;
          is_delegated_child: number;
          delegation_depth: number;
        }, [string]>(
          'SELECT is_trigger_origin, is_delegated_child, delegation_depth FROM daemon_session_provenance WHERE session_id = ?',
        ).get(sessionId);
        const nextTrigger = patch.isTriggerOrigin !== undefined
          ? (patch.isTriggerOrigin ? 1 : 0)
          : (existing?.is_trigger_origin ?? (triggerOriginSessions.has(sessionId) ? 1 : 0));
        const nextDelegated = patch.isDelegatedChild !== undefined
          ? (patch.isDelegatedChild ? 1 : 0)
          : (existing?.is_delegated_child ?? (delegatedChildSessions.has(sessionId) ? 1 : 0));
        const nextDepth = patch.delegationDepth !== undefined
          ? Math.max(0, Math.floor(patch.delegationDepth))
          : (existing?.delegation_depth ?? (delegationDepth.get(sessionId) ?? 0));
        sink.db.query(
          `INSERT INTO daemon_session_provenance (session_id, is_trigger_origin, is_delegated_child, delegation_depth, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(session_id) DO UPDATE SET
             is_trigger_origin = excluded.is_trigger_origin,
             is_delegated_child = excluded.is_delegated_child,
             delegation_depth = excluded.delegation_depth,
             updated_at = excluded.updated_at`,
        ).run(sessionId, nextTrigger, nextDelegated, nextDepth, Date.now());
      } catch {
        // Non-fatal if DB closed during shutdown
      }
    };

    const deleteSessionProvenance = (sessionId: string): void => {
      if (live.daemonStopped || sink.isClosed()) return;
      try {
        sink.db.query('DELETE FROM daemon_session_provenance WHERE session_id = ?').run(sessionId);
      } catch {
        // Non-fatal if DB closed during shutdown
      }
    };

    const markDelegatedChild = (sessionId: string, depth: number): void => {
      delegatedChildSessions.add(sessionId);
      delegationDepth.set(sessionId, depth);
      persistSessionProvenance(sessionId, { isDelegatedChild: true, delegationDepth: depth });
    };

    const releaseDelegatedChild = (sessionId: string): void => {
      delegatedChildSessions.delete(sessionId);
      persistSessionProvenance(sessionId, { isDelegatedChild: false });
    };

    const markTriggerOrigin = (sessionId: string, parentSessionId?: string): void => {
      triggerOriginSessions.add(sessionId);
      persistSessionProvenance(sessionId, { isTriggerOrigin: true });
      if (live.triggersEngine) {
        try {
          live.triggersEngine.markTriggerOriginSession(sessionId, {
            ...(parentSessionId ? { parentSessionId } : {}),
          });
        } catch {
          // Non-fatal if trigger DB closed during shutdown
        }
      }
    };

    const isTriggerOrigin = (sessionId: string): boolean => {
      if (triggerOriginSessions.has(sessionId)) return true;
      if (live.triggersEngine) {
        try {
          return live.triggersEngine.isTriggerOriginSession(sessionId);
        } catch {
          return false;
        }
      }
      return false;
    };

    const activeTriggerSlotReleases = new Map<string, () => void>();

    const tryAcquireTriggerSlotForSession = (sessionId: string): boolean => {
      const trigEngine = live.triggersEngine;
      if (!trigEngine || trigEngine.isDisposed()) return false;
      if (!trigEngine.tryAcquireTriggerRunSlot()) return false;
      let released = false;
      const release = (): void => {
        if (released) return;
        released = true;
        if (trigEngine.isDisposed()) return;
        try {
          trigEngine.releaseTriggerRunSlot();
        } catch {
          // ignore if triggers engine disposed
        }
      };
      activeTriggerSlotSessions.add(sessionId);
      activeTriggerSlotReleases.set(sessionId, release);
      return true;
    };

    const registerTransferredTriggerSlot = (sessionId: string, releaseSlot: () => void): void => {
      activeTriggerSlotSessions.add(sessionId);
      activeTriggerSlotReleases.set(sessionId, releaseSlot);
    };

    const releaseTriggerSlotForSession = (sessionId: string): void => {
      activeTriggerSlotSessions.delete(sessionId);
      const release = activeTriggerSlotReleases.get(sessionId);
      if (!release) return;
      activeTriggerSlotReleases.delete(sessionId);
      try {
        release();
      } catch {
        // ignore if triggers engine disposed
      }
    };

    const resolveTargetProject = (
      explicitProjectId: string | undefined,
      contextLabel: string,
      hint?: { readonly cwd?: string | undefined; readonly sessionId?: string | undefined },
    ): ProjectRecord => {
      const projects = sink.listProjects();
      if (explicitProjectId && explicitProjectId.trim()) {
        const found = projects.find((p) => p.id === explicitProjectId.trim());
        if (!found) {
          throw new Error(`Project not found: ${explicitProjectId} (${contextLabel})`);
        }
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
        const resolvedHint = resolve(hint.cwd.trim());
        let bestMatch: ProjectRecord | undefined;
        let bestLen = -1;
        for (const p of projects) {
          const root = resolve(p.path);
          if (resolvedHint === root || resolvedHint.startsWith(`${root}${sep}`)) {
            if (root.length > bestLen) {
              bestMatch = p;
              bestLen = root.length;
            }
          }
        }
        if (bestMatch) return bestMatch;
      }
      if (projects.length === 1) {
        return projects[0]!;
      }
      if (projects.length === 0) {
        throw new Error(`Cannot ${contextLabel}: no project workspace is registered`);
      }
      // Multi-project fallback: when unambiguous via most-recently-active session, use that project
      const sessionsByRecent = [...sink.listSessions()].sort((a, b) => b.updatedAt - a.updatedAt);
      if (sessionsByRecent.length > 0) {
        const latestProj = projects.find((p) => p.id === sessionsByRecent[0]!.projectId);
        if (latestProj) return latestProj;
      }
      throw new Error(
        `Cannot ${contextLabel}: multiple project workspaces (${projects.length}) are registered; specify an explicit projectId`,
      );
    };

    const resolveSessionCwd = (sessionId: string): string | undefined => {
      const sess = sink.getSession(sessionId);
      if (!sess) return undefined;
      const proj = sink.listProjects().find((p) => p.id === sess.projectId);
      return sess.worktreePath ?? proj?.path;
    };

    let sourceScreeningSeq = 0;
    const screenUntrustedContent = async (
      origin: string,
      rawText: string,
    ): Promise<{ readonly text: string; readonly held: boolean; readonly holdReason?: string | undefined }> => {
      const trimmed = rawText.slice(0, 39_000);
      const ac = new AbortController();
      const rev = `screen_${++sourceScreeningSeq}`;
      const owner = createProtectedSourceOwner({
        authority: {
          ownerId: `daemon:${origin}`,
          revision: rev,
          retention: 'ephemeral-no-log',
          signal: ac.signal,
          assertCurrent: () => {
            if (live.daemonStopped || daemonShutdownAbort.signal.aborted) {
              throw new Error('Daemon shutting down');
            }
          },
        },
        // Use classic local-literal screening synchronously when no local System One port is configured,
        // or semantic screening when a live judgmentPort is active.
        port: live.currentJudgmentPort,
        declaredSecrets: secretValuesProvider,
      });
      try {
        const captured = owner.capture([trimmed]);
        const screened = await owner.screen(captured, { signal: daemonShutdownAbort.signal });
        if (screened.status === 'settled') {
          const projected = owner.project(screened.receipt);
          return { text: projected[0] ?? '', held: false };
        }
        return {
          text: redactLocalText(trimmed, secretValuesProvider()),
          held: true,
          holdReason: screened.reason,
        };
      } catch {
        return {
          text: redactLocalText(trimmed, secretValuesProvider()),
          held: true,
          holdReason: 'route-unavailable',
        };
      } finally {
        await owner.close().catch(() => {});
      }
    };

    const canonicalizeWorktreePath = (raw: string): string => {
      const resolved = resolve(raw);
      try {
        return realpathSync(resolved);
      } catch {
        return resolved;
      }
    };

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

    const requireGitOsContainment = (): boolean => policy.requiresOsContainment();
    const contractWorktreeProvisioner: ContractWorktreeProvisioner = {
      createWorktree: async (input) => {
        const safeContractSlug = input.contractId.replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 32);
        const safeAttemptSlug = input.attemptId.replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 32);
        const branchName = `gv/contract-${safeContractSlug}-${safeAttemptSlug}`;
        const worktreePath = join(dataDir, 'worktrees', `${safeContractSlug}-${safeAttemptSlug}`);
        const wt = await createWorktree({
          repoRoot: input.projectPath,
          branchName,
          worktreePath,
          requireOsContainment: requireGitOsContainment,
        });
        return {
          worktreePath: wt.path,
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
          const safeProjectPath = assertSafeWorkspaceDir(input.projectPath, 'projectPath');
          const hardenedArgs = buildHardenedGitArgs(safeProjectPath, [
            'rev-parse',
            '--verify',
            `${input.branchName}^{commit}`,
          ]);
          const hardenedEnv = buildHardenedGitEnv(buildSanitizedEnv(process.env));
          const revRes = await runContained(['git', ...hardenedArgs], {
            cwd: safeProjectPath,
            workspaceRoot: safeProjectPath,
            timeoutMs: 15_000,
            env: hardenedEnv,
            replaceEnv: true,
            ...(requireGitOsContainment() ? { boundary: 'required' as const, useBubblewrap: true } : {}),
          });
          const actualSha = revRes.exitCode === 0 ? revRes.stdout.trim().toLowerCase() : '';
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
          const sessionsByRecent = [...sink.listSessions()].sort((a, b) => b.updatedAt - a.updatedAt);
          if (sessionsByRecent.length > 0) {
            const latestProj = projects.find((p) => p.id === sessionsByRecent[0]!.projectId);
            if (latestProj) return latestProj.path;
          }
          return projects[0]!.path;
        }
      } catch {
        // fallback to daemon cwd
      }
      return process.cwd();
    };

    const pluginHost = new DaemonPluginHost({
      dataDir,
      tools,
      allowThirdPartyPlugins,
      getWorkspaceRoot: resolvePrimaryWorkspaceRoot,
      getSkillsRegistry: () => live.skillsRegistry,
      getPolicyGate: () => policy,
      requireOsContainment: () => policy.requiresOsContainment(),
      secretResolver: (k) => secrets.resolveRef(k),
      secretValuesProvider,
      readSetting: (key) => sink.getSetting<unknown>(key, undefined),
      onUiNotify: (notification) => {
        auth.broadcastCustomEvent(
          {
            type: 'plugin.notify',
            ...notification,
          },
          { adminOnly: true },
        );
      },
      onUiPrompt: (prompt) => {
        auth.broadcastCustomEvent(
          {
            type: 'plugin.prompt',
            ...prompt,
          },
          { adminOnly: true },
        );
      },
      onPluginEvent: (eventName, payload, sourcePluginId) => {
        const safePayload = redactValue(payload, 'local', { secretValues: secretValuesProvider() });
        auth.broadcastCustomEvent(
          {
            type: 'plugin.event',
            eventName,
            sourcePluginId,
            payload: safePayload,
          },
          { adminOnly: true },
        );
      },
    });
    pluginHostCleanupRef = pluginHost;

    const runPreSessionHooks = async (input: {
      readonly projectId: string;
      readonly title: string;
      readonly cwd?: string | undefined;
      readonly driverId?: string | undefined;
      readonly model?: string | undefined;
      readonly source?: string | undefined;
    }): Promise<void> => {
      const effectiveCwd = input.cwd ?? sink.listProjects().find((pr) => pr.id === input.projectId)?.path;
      const target = input.driverId ?? input.source ?? 'session';
      if (live.hooksEngine) {
        const preSessionRes = await live.hooksEngine.dispatchAsync('pre-session', target, {
          cwd: effectiveCwd,
          summary: input.title.slice(0, 200),
          input: {
            projectId: input.projectId,
            title: input.title,
            ...(input.driverId !== undefined ? { driverId: input.driverId } : {}),
            ...(input.model !== undefined ? { model: input.model } : {}),
            ...(input.source !== undefined ? { source: input.source } : {}),
          },
          eventPath: 'pre:session:create',
          signal: daemonShutdownAbort.signal,
        });
        if (!preSessionRes.allowed) {
          throw new Error(
            `Session creation denied by hook${preSessionRes.deniedBy ? ` "${preSessionRes.deniedBy}"` : ''}: ${preSessionRes.reason ?? 'blocked by pre-session hook'}`,
          );
        }
      }
      const pluginPreSession = await pluginHost.runHooks('pre-session', {
        target,
        cwd: effectiveCwd,
        projectId: input.projectId,
        title: input.title,
        ...(input.driverId !== undefined ? { driverId: input.driverId } : {}),
        ...(input.model !== undefined ? { model: input.model } : {}),
        ...(input.source !== undefined ? { source: input.source } : {}),
      });
      if (!pluginPreSession.allowed) {
        throw new Error(
          `Session creation denied by plugin hook: ${pluginPreSession.reason ?? 'blocked by pre-session hook'}`,
        );
      }
    };

    let localHttpDispatchRef: ((req: Request) => Promise<Response>) | null = null;
    const settingSubscribers = new Map<string, Set<(newValue: unknown) => void>>();
    settingSubscribersCleanupRef = settingSubscribers;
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
    const notifySettingChanged = (key: string, newValue: unknown): void => {
      const subs = settingSubscribers.get(key);
      if (!subs) return;
      for (const cb of [...subs]) {
        try { cb(newValue); } catch { /* observer never breaks setting update */ }
      }
    };
    let fleetRef: FleetCoordinator | null = null;
    let assertSessionTurnDriverAllowedRef:
      | ((session: { readonly driverId: DriverId; readonly model?: string | undefined }) => void)
      | null = null;
    const sessionScopeLookup: SessionScopeLookup = {
      resolveFleetNodeSessionId: (nodeId: string) =>
        createSessionScopeLookup(sink, fleetRef).resolveFleetNodeSessionId!(nodeId),
      hasFleetNode: (nodeId: string) =>
        createSessionScopeLookup(sink, fleetRef).hasFleetNode!(nodeId),
      resolveApprovalSessionId: (approvalId: string) =>
        sink.getApproval(approvalId.trim())?.sessionId,
      resolveSessionCwd: (sessionId: string) =>
        resolveSessionCwd(sessionId.trim()),
      hasSessionCheckpoint: (sessionId: string, checkpointId: string, commitSha: string) =>
        createSessionScopeLookup(sink, fleetRef).hasSessionCheckpoint!(sessionId, checkpointId, commitSha),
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
      onControllerChanged: (next) => { relayReachabilityCleanupRef.current = next; },
      sessionScopeLookup,
    });

    const readTierModelsFromSettings = (): Partial<Record<DecisionRouterTier, string>> => {
      const raw = sink.getSetting<unknown>('routing.tierModels', null);
      const out: Partial<Record<DecisionRouterTier, string>> = {};
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        const rec = raw as Record<string, unknown>;
        for (const tier of ['fast', 'standard', 'deep'] as const) {
          if (typeof rec[tier] === 'string' && rec[tier].trim()) {
            out[tier] = rec[tier].trim();
          }
        }
      }
      return out;
    };
    const liveTierModels: Partial<Record<DecisionRouterTier, string>> = readTierModelsFromSettings();
    const effectiveTierModelsProxy: Partial<Record<DecisionRouterTier, string>> = new Proxy(liveTierModels, {
      get(target, prop, receiver) {
        const override = turnVirtualModelOverridesStorage.getStore()?.tierModels;
        if (override && typeof prop === 'string' && Object.hasOwn(override, prop)) {
          return override[prop as DecisionRouterTier];
        }
        return Reflect.get(target, prop, receiver);
      },
      ownKeys(target) {
        const override = turnVirtualModelOverridesStorage.getStore()?.tierModels;
        return Reflect.ownKeys(override ?? target);
      },
      getOwnPropertyDescriptor(target, prop) {
        const override = turnVirtualModelOverridesStorage.getStore()?.tierModels;
        if (override && typeof prop === 'string' && Object.hasOwn(override, prop)) {
          return Object.getOwnPropertyDescriptor(override, prop);
        }
        return Reflect.getOwnPropertyDescriptor(target, prop);
      },
    });
    const readPromptCacheWarmingSettings = (): { enabled: boolean; maxIdleWindowMinutes: number; intervalMinutes: number } => {
      const warmingEnabled = sink.getSetting<boolean>('promptCache.warming.enabled', false) === true;
      const warmingMaxIdle = sink.getSetting<number>('promptCache.warming.maxIdleWindowMinutes', 15);
      const warmingInterval = sink.getSetting<number>('promptCache.warming.intervalMinutes', 4);
      return {
        enabled: warmingEnabled,
        maxIdleWindowMinutes: Number.isFinite(warmingMaxIdle) ? warmingMaxIdle : 15,
        intervalMinutes: Number.isFinite(warmingInterval) ? warmingInterval : 4,
      };
    };
    const livePromptCacheWarming: {
      enabled: boolean;
      maxIdleWindowMinutes: number;
      intervalMinutes: number;
    } = readPromptCacheWarmingSettings();
    const rawBudgetAlertUsd = sink.getSetting<unknown>('promptCache.warming.budgetAlertUsd', null);
    const promptCacheWarmingBudgetAlertUsd =
      typeof rawBudgetAlertUsd === 'number' && Number.isFinite(rawBudgetAlertUsd) && rawBudgetAlertUsd > 0
        ? rawBudgetAlertUsd
        : undefined;

    let isPeerExposedRef: (sessionId: string) => boolean = () => false;
    let getActiveTurnSignalRef: (sessionId: string) => AbortSignal | undefined = () => undefined;
    let nativeDriver: NativeAgentDriver | undefined;
    let claudeDriver: ClaudeCodeAgentDriver | undefined;
    const drivers = new DriverRegistry();
    driversCleanupRef = drivers;
    const harnessProviderService = new HarnessProviderService((id) => drivers.get(id));
    if (options.customDrivers && options.customDrivers.length > 0) {
      for (const d of options.customDrivers) drivers.register(d);
    } else {
      // Expose only direct-declarable tools (`exposure !== 'codemode'`) to provider tool schemas while keeping
      // ALL tools (including `exposure === 'codemode'`) invokable inside QuickJS `codemode`.
      const directToolsRegistry = new Proxy(tools, {
        get(target, prop, receiver) {
          if (prop === 'list') {
            return () => target.listDirectTools();
          }
          const value: unknown = Reflect.get(target, prop, receiver);
          return typeof value === 'function'
            ? (...args: unknown[]) => Reflect.apply(value as (...fnArgs: unknown[]) => unknown, target, args)
            : value;
        },
      });
      const cacheEnabled = sink.getSetting<boolean>('promptCache.enabled', true) !== false;
      const extendedTtlRaw = sink.getSetting<unknown>('promptCache.extendedTtl', null);
      const extended1hFlag = sink.getSetting<boolean>('promptCache.extended1hTtl', false) === true;
      const stableTtl: '5m' | '1h' = extendedTtlRaw === '1h' || extended1hFlag ? '1h' : '5m';
      nativeDriver = new NativeAgentDriver({
        tools: directToolsRegistry,
        exposure,
        taintLedger: policy.taintLedger,
        judgmentPort: () => live.currentJudgmentPort,
        resolveEndpoint: (model) => pluginHost.resolveProviderEndpoint(model),
        secretResolver: (k) => secrets.resolveRef(k),
        secretResolverAsync: (k) => secrets.resolveRefAsync(k),
        secretWriter: (k, v) => secrets.set(k, v, 'daemon-needed'),
        secretValuesProvider,
        requireOsContainment: () => policy.requiresOsContainment(),
        customProvidersPath: join(dataDir, 'providers.json'),
        compactionSnapshotDir: dbPath !== ':memory:' ? join(dataDir, 'compaction-snapshots') : undefined,
        contextWindowOverridesPath: dbPath !== ':memory:' ? join(dataDir, 'context-window-overrides.json') : undefined,
        modelCatalogCacheDir: dbPath !== ':memory:' ? join(dataDir, 'cache') : undefined,
        cacheConfig: { enabled: cacheEnabled, stableTtl },
        promptCacheWarming: livePromptCacheWarming,
        ...(promptCacheWarmingBudgetAlertUsd !== undefined ? { promptCacheWarmingBudgetAlertUsd } : {}),
        tierModels: effectiveTierModelsProxy,
        preferDistillerCompaction: true,
        fallbackModels: () => {
          const override = turnVirtualModelOverridesStorage.getStore()?.fallbackModels;
          if (override !== undefined) return override;
          const raw = sink.getSetting<unknown>('model.fallbackChain', []);
          return Array.isArray(raw) ? raw.filter((m): m is string => typeof m === 'string' && m.trim().length > 0) : [];
        },
        onPreCompact: async (hctx) => {
          const cwd = resolveSessionCwd(hctx.sessionId);
          const turnSig = getActiveTurnSignalRef(hctx.sessionId);
          const compactSignal = turnSig ? AbortSignal.any([daemonShutdownAbort.signal, turnSig]) : daemonShutdownAbort.signal;
          if (live.hooksEngine) {
            const res = await live.hooksEngine.dispatchAsync('pre-compact', hctx.strategy, {
              cwd,
              sessionId: hctx.sessionId,
              summary: `Compacting ${hctx.messageCount} messages (${hctx.trigger})`,
              input: { strategy: hctx.strategy, trigger: hctx.trigger, messageCount: hctx.messageCount },
              eventPath: `pre:compact:${hctx.strategy}`,
              signal: compactSignal,
            });
            if (!res.allowed) {
              return { allow: false, ...(res.reason ? { reason: res.reason } : {}) };
            }
          }
          const pluginRes = await pluginHost.runHooks('pre-compact', {
            target: hctx.strategy,
            cwd,
            sessionId: hctx.sessionId,
            strategy: hctx.strategy,
            trigger: hctx.trigger,
            messageCount: hctx.messageCount,
          });
          return { allow: pluginRes.allowed, ...(pluginRes.reason ? { reason: pluginRes.reason } : {}) };
        },
        onPostCompact: async (hctx) => {
          // Clear stale daemon pendingContextEdits after auto-compaction so old edits never replay onto compacted history
          pendingContextEdits.delete(hctx.sessionId);
          const cwd = resolveSessionCwd(hctx.sessionId);
          const turnSig = getActiveTurnSignalRef(hctx.sessionId);
          const compactSignal = turnSig ? AbortSignal.any([daemonShutdownAbort.signal, turnSig]) : daemonShutdownAbort.signal;
          if (live.hooksEngine) {
            await live.hooksEngine.dispatchAsync('post-compact', hctx.strategy, {
              cwd,
              sessionId: hctx.sessionId,
              summary: `Compacted ${hctx.messagesBefore} -> ${hctx.messagesAfter} messages (${hctx.trigger})`,
              input: {
                strategy: hctx.strategy,
                trigger: hctx.trigger,
                messagesBefore: hctx.messagesBefore,
                messagesAfter: hctx.messagesAfter,
                ...(hctx.snapshotId ? { snapshotId: hctx.snapshotId } : {}),
              },
              eventPath: `post:compact:${hctx.strategy}`,
              signal: compactSignal,
            }).catch(() => {});
          }
          await pluginHost.runHooks('post-compact', {
            target: hctx.strategy,
            cwd,
            sessionId: hctx.sessionId,
            strategy: hctx.strategy,
            trigger: hctx.trigger,
            messagesBefore: hctx.messagesBefore,
            messagesAfter: hctx.messagesAfter,
            ...(hctx.snapshotId ? { snapshotId: hctx.snapshotId } : {}),
          }).catch(() => {});
        },
      });
      nativeDriverCleanupRef = nativeDriver;
      const requireOsContainmentFn = () => policy.requiresOsContainment();
      claudeDriver = new ClaudeCodeAgentDriver({
        stateDir: dataDir,
        requireOsContainment: requireOsContainmentFn,
        onAuthChanged: (profileId) => harnessProviderService.invalidate('claude-code', profileId),
      });
      claudeDriverCleanupRef = claudeDriver;
      // Dynamically compute `acpRunnerCeiling` per session using the session's actual `cwd`, live clamped permission mode,
      // untrusted-party ceiling, and fail-closed OS containment posture.
      const baseAcpDriver = new AcpAgentDriver({ sandboxPolicy: 'contain' });
      const dynamicAcpDriver: AgentDriver = {
        id: baseAcpDriver.id,
        displayName: baseAcpDriver.displayName,
        capabilities: baseAcpDriver.capabilities,
        probeStatus: () => baseAcpDriver.probeStatus(),
        startSession: (sessionOpts) => {
          const effMode = policy.clampPermissionMode(
            sessionOpts.permissionMode ?? sink.getSetting<PermissionMode>('permissions.mode', 'jev-decides'),
          );
          const isUntrustedParty =
            sessionOpts.turnInputParty?.party === 'other'
            || isPeerExposedRef(sessionOpts.sessionId);
          const effectiveTurnInputParty =
            sessionOpts.turnInputParty?.party === 'other'
              ? sessionOpts.turnInputParty
              : isUntrustedParty
                ? { party: 'other' as const, who: 'peer' }
                : sessionOpts.turnInputParty;
          const dynamicCeiling: AcpRunnerCeilingTask = {
            tools: effMode === 'plan' || managedPolicy?.limits?.maxPermissionMode === 'plan' || isUntrustedParty
              ? ['read', 'find']
              : ['read', 'find', 'edit', 'write', 'exec', 'fetch'],
            workingDirectory: sessionOpts.cwd,
          };
          const sessionAcpDriver = new AcpAgentDriver({
            runnerCeiling: dynamicCeiling,
            sandboxPolicy: 'contain',
            requireOsContainment: () =>
              policy.requiresOsContainment()
              || exposure.isExposed(sessionOpts.sessionId)
              || isUntrustedParty,
          });
          return sessionAcpDriver.startSession({
            ...sessionOpts,
            permissionMode: effMode,
            ...(effectiveTurnInputParty ? { turnInputParty: effectiveTurnInputParty } : {}),
          });
        },
      };
      drivers.register(nativeDriver);
      drivers.register(claudeDriver);
      drivers.register(new CodexAgentDriver({ requireOsContainment: requireOsContainmentFn }));
      drivers.register(new OpenCodeAgentDriver({ requireOsContainment: requireOsContainmentFn }));
      drivers.register(new MuseAgentDriver({ requireOsContainment: requireOsContainmentFn }));
      drivers.register(dynamicAcpDriver);
      drivers.register(new AntigravityAgentDriver({
        baseHome: dataDir,
        sandboxPolicy: 'contain',
        requireOsContainment: requireOsContainmentFn,
      }));
    }

    const updatePromptCacheWarming = (): void => {
      const next = readPromptCacheWarmingSettings();
      const rawBudget = sink.getSetting<unknown>('promptCache.warming.budgetAlertUsd', null);
      const budgetAlertUsd =
        typeof rawBudget === 'number' && Number.isFinite(rawBudget) && rawBudget > 0
          ? rawBudget
          : undefined;
      livePromptCacheWarming.enabled = next.enabled;
      livePromptCacheWarming.maxIdleWindowMinutes = next.maxIdleWindowMinutes;
      livePromptCacheWarming.intervalMinutes = next.intervalMinutes;
      nativeDriver?.updatePromptCacheSettings({
        enabled: next.enabled,
        maxIdleWindowMinutes: next.maxIdleWindowMinutes,
        intervalMinutes: next.intervalMinutes,
        budgetAlertUsd,
      });
    };

    const updateTierModels = (): void => {
      const next = readTierModelsFromSettings();
      delete liveTierModels.fast;
      delete liveTierModels.standard;
      delete liveTierModels.deep;
      if (next.fast) liveTierModels.fast = next.fast;
      if (next.standard) liveTierModels.standard = next.standard;
      if (next.deep) liveTierModels.deep = next.deep;
    };

    // Probe driver availability cleanly (never spawns live Antigravity!)
    sink.setDriverStatuses(await drivers.probeAll());

    const fleet = new FleetCoordinator(sink, {
      redactText: (t) => redactLocalText(t, secretValuesProvider()),
      onStopNode: (node) => {
        if (node.sessionId) {
          pausedFleetSessions.delete(node.sessionId);
          releaseDelegatedChild(node.sessionId);
          engine.cancelTurn(node.sessionId);
        }
      },
      onInterruptNode: (node) => {
        if (node.sessionId) {
          pausedFleetSessions.delete(node.sessionId);
          releaseDelegatedChild(node.sessionId);
          engine.cancelTurn(node.sessionId);
        }
      },
      onKillNode: (node) => {
        if (node.sessionId) {
          pausedFleetSessions.delete(node.sessionId);
          releaseDelegatedChild(node.sessionId);
          engine.cancelTurn(node.sessionId);
          const ds = activeDriverSessions.get(node.sessionId);
          if (ds) {
            activeDriverSessions.delete(node.sessionId);
            void ds.session.stop().catch(() => {});
          }
        }
      },
      onPauseNode: (node) => {
        if (node.sessionId) {
          pausedFleetSessions.add(node.sessionId);
          engine.cancelTurn(node.sessionId);
        }
      },
      onResumeNode: (node) => {
        if (!node.sessionId) return false;
        const sid = node.sessionId;
        pausedFleetSessions.delete(sid);
        const drained = engine.drainSessionQueue(sid);
        const refreshedSess = sink.getSession(sid);
        const hasQueued = sink.listQueued(sid).length > 0;
        const isStillRunningTurn = Boolean(refreshedSess && refreshedSess.status !== 'idle' && refreshedSess.activeTurnId);
        // Ephemeral `turn_*` nodes belong to a single cancelled turn; even if a queued turn drains
        // (creating a brand-new `turn_<next>` node), this `turn_*` node must settle cleanly to `'done'`.
        if (node.id.startsWith('turn_')) {
          return false;
        }
        if (drained) {
          return true;
        }
        // Rapid pause->resume while Turn 1 is still settling its abort and queued work is waiting to drain:
        if (isStillRunningTurn && hasQueued) {
          return true;
        }
        // No queued work resumed and no pending drain: release any delegated subagent slot and return `false`
        // so `FleetCoordinator.resumeNode` settles the node cleanly to `'idle'` (session) or `'done'` (subagent).
        if (delegatedChildSessions.has(sid) && !isStillRunningTurn) {
          releaseDelegatedChild(sid);
        }
        return false;
      },
      onSteerNode: async (node, message) => {
        if (!node.sessionId) {
          throw new Error(`Fleet node "${node.id}" is not bound to a conversational session`);
        }
        const targetSessionId = node.sessionId;
        return withKeyedLock(sessionMutationLocks, targetSessionId, async () => {
          if (live.daemonStopped || sink.isClosed()) return false;
          const sess = sink.getSession(targetSessionId);
          if (!sess) {
            throw new Error(`Session not found: ${targetSessionId}`);
          }
          if (sess.status === 'closed') {
            throw new Error(`Session "${targetSessionId}" is closed`);
          }
          assertSessionTurnDriverAllowedRef?.(sess);
          const safeMessage = redactLocalText(message, secretValuesProvider());
          if (pausedFleetSessions.has(targetSessionId)) {
            // Priority-enqueue at position 0 (rather than tail) while paused
            engine.steerMessage(targetSessionId, safeMessage);
            return true;
          }
          const ds = activeDriverSessions.get(targetSessionId);
          const sessionOv = engine.getSessionOverrides(targetSessionId);
          const effectivePermMode = policy.clampPermissionMode(
            sessionOv?.permissionMode ?? sink.getSetting<PermissionMode>('permissions.mode', 'jev-decides'),
          );
          const nowNonOwner = sessionOv?.turnInputParty?.party === 'other' || isPeerExposedRef(targetSessionId);
          const nowExposed = exposure.isExposed(targetSessionId) || nowNonOwner;
          const securityBoundaryDrifted = Boolean(
            ds
            && (
              ds.permissionMode !== effectivePermMode
              || (!ds.isNonOwner && nowNonOwner)
              || (!ds.exposed && nowExposed)
            ),
          );
          if (securityBoundaryDrifted && ds) {
            activeDriverSessions.delete(targetSessionId);
            if (sess.status === 'idle') {
              await ds.session.stop().catch(() => {});
              if (live.daemonStopped || sink.isClosed()) return false;
              const liveAfterStop = sink.getSession(targetSessionId);
              if (!liveAfterStop || liveAfterStop.status === 'closed') return false;
              engine.steerMessage(targetSessionId, safeMessage);
              return true;
            }
            // Mirror rpc-sessions.ts: commit steerMessage (priority enqueue + cancel) BEFORE awaiting slow stop()
            // so lower-priority queued turns cannot drain ahead of this steer while the drifted driver exits.
            try {
              engine.steerMessage(targetSessionId, safeMessage);
            } catch (err) {
              await ds.session.stop().catch(() => {});
              throw err;
            }
            await ds.session.stop().catch(() => {});
            return true;
          }
          if (sess.status === 'running' && ds?.session.steer) {
            const driverId = sess.driverId;
            const hookRes = await runPreTurnHooksForSteer({
              sessionId: targetSessionId,
              cwd: resolveSessionCwd(targetSessionId),
              prompt: safeMessage,
            });
            if (!hookRes.allowed) {
              throw new Error(hookRes.reason ?? 'Steer blocked by pre-turn hook');
            }
            const hookedMessage = redactLocalText(hookRes.prompt, secretValuesProvider());
            if (live.daemonStopped || sink.isClosed()) return false;
            const liveSess = sink.getSession(targetSessionId);
            if (!liveSess || liveSess.status === 'closed') return false;
            if (pausedFleetSessions.has(targetSessionId)) {
              engine.steerMessage(targetSessionId, safeMessage);
              return true;
            }
            const postHookOv = engine.getSessionOverrides(targetSessionId);
            const postHookPermMode = policy.clampPermissionMode(
              postHookOv?.permissionMode ?? sink.getSetting<PermissionMode>('permissions.mode', 'jev-decides'),
            );
            const postHookNonOwner = postHookOv?.turnInputParty?.party === 'other' || isPeerExposedRef(targetSessionId);
            const postHookExposed = exposure.isExposed(targetSessionId) || postHookNonOwner;
            const liveDs = activeDriverSessions.get(targetSessionId);
            const postHookDrifted = Boolean(
              liveDs
              && (
                liveDs.permissionMode !== postHookPermMode
                || (!liveDs.isNonOwner && postHookNonOwner)
                || (!liveDs.exposed && postHookExposed)
              ),
            );
            if (postHookDrifted && liveDs) {
              if (activeDriverSessions.get(targetSessionId) === liveDs) {
                activeDriverSessions.delete(targetSessionId);
              }
              if (liveSess.status !== 'idle') {
                try {
                  engine.steerMessage(targetSessionId, safeMessage);
                } catch (err) {
                  await liveDs.session.stop().catch(() => {});
                  throw err;
                }
                await liveDs.session.stop().catch(() => {});
                return true;
              }
              await liveDs.session.stop().catch(() => {});
            } else if (liveSess.status === 'running' && liveDs?.session.steer) {
              try {
                await liveDs.session.steer(hookedMessage);
                const freshSess = sink.isClosed() ? undefined : sink.getSession(targetSessionId);
                if (live.daemonStopped || sink.isClosed() || !freshSess) return false;
                const now = Date.now();
                sink.commit([
                  {
                    event: {
                      type: 'message.upserted',
                      message: {
                        id: randomUUID(),
                        sessionId: targetSessionId,
                        ...(freshSess.activeTurnId ? { turnId: freshSess.activeTurnId } : {}),
                        role: 'user',
                        content: hookedMessage,
                        driverId: freshSess.driverId || driverId,
                        deliveryState: 'sent',
                        createdAt: now,
                        updatedAt: now,
                      },
                    },
                    sessionId: targetSessionId,
                  },
                ]);
                return true;
              } catch {
                // In-place steer rejected (e.g. driver session closed concurrently): fall back to event-sourced steerMessage
              }
            }
            if (!live.daemonStopped && !sink.isClosed() && sink.getSession(targetSessionId)) {
              // Pass unhooked `safeMessage` on fallback because SessionEngine runs `onPreTurn` hooks
              engine.steerMessage(targetSessionId, safeMessage);
              return true;
            }
            return false;
          }
          // Interrupt running/waiting_approval turns at priority position 0, or start turn if idle
          engine.steerMessage(targetSessionId, safeMessage);
          return true;
        });
      },
    });
    fleetRef = fleet;
    engine.setSessionTerminatedPredicate((sessionId) => fleet.isSessionTerminated(sessionId));
    const syncObservedFleetProcesses = async (): Promise<void> => {
      if (live.daemonStopped || sink.isClosed() || process.env['GOODVIBES_TEST_ISOLATED'] === '1') return;
      if (process.platform !== 'linux') return;
      try {
        const lines: string[] = [];
        for (const entry of readdirSync('/proc')) {
          if (!/^\d+$/.test(entry)) continue;
          const pid = Number.parseInt(entry, 10);
          if (!Number.isFinite(pid) || pid <= 0 || pid === process.pid) continue;
          try {
            const raw = readFileSync(`/proc/${entry}/cmdline`, 'utf8');
            const cmd = raw.replace(/\0+/g, ' ').trim();
            if (cmd) lines.push(`${pid} ${cmd}`);
          } catch {
            // Process exited or unreadable
          }
        }
        const observed = detectObservedExternalProcesses(
          lines.join('\n'),
          new Set([process.pid]),
          (text) => redactLocalText(text, secretValuesProvider()),
        );
        fleet.syncObservedExternalProcesses(observed);
      } catch {
        // Best-effort process observation
      }
    };

    const resolvePtyCallerContext = (): PtyAccessContext | undefined => {
      const caller = requestPrincipalStorage.getStore();
      if (!caller) return undefined;
      const isAdmin =
        caller.kind === 'owner'
        || (caller.kind === 'device' && caller.peerCeiling === undefined && caller.scopes.includes('admin'));
      return {
        principalId: caller.kind === 'owner' ? 'owner' : `device:${caller.deviceId}`,
        ...(caller.sessionId !== undefined ? { sessionId: caller.sessionId } : {}),
        isAdmin,
        ...(isAdmin ? {} : { allowedWorkspaceRoots: sink.listProjects().map((p) => p.path) }),
      };
    };

    const pty = new PtyManager(
      (ev) => { sink.commit([{ event: ev }]); },
      secretValuesProvider,
      {
        requireOsContainment: () => policy.requiresOsContainment(),
        resolveCallerContext: resolvePtyCallerContext,
      },
    );
    const preview = new PreviewRegistry((ev) => { sink.commit([{ event: ev }]); });
    const github = new GitHubForgeService({
      secretResolver: (k) => secrets.resolveRef(k),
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

    const isDaemonIdle = (): boolean => {
      if (live.daemonStopped || sink.isClosed()) return false;
      if (live.activeTurnCount > 0 || engine.getOutboxWorkerStats().activeEffects > 0) return false;
      if (sink.getNextOutboxDelayMs() !== null) return false;
      return !sink.listSessions().some((s) => s.status === 'running' || s.status === 'waiting_approval');
    };
    let stopDaemonRef: (() => Promise<void>) | undefined;
    const defaultUpdaterBinaryPath = options.autoUpdate?.binaryPath ?? resolveDefaultRollbackTargets(options)?.[0]?.path;
    const autoUpdater = new DaemonAutoUpdater({
      currentVersion: DAEMON_VERSION,
      ...(defaultUpdaterBinaryPath ? { binaryPath: defaultUpdaterBinaryPath } : {}),
      ...(options.autoUpdate ?? {}),
      releasesUrlNow: options.autoUpdate?.releasesUrlNow ?? (() => {
        if (sink.hasSetting('update.releasesUrl')) {
          const saved = sink.getSetting<unknown>('update.releasesUrl', null);
          return typeof saved === 'string' && saved.trim() ? saved.trim() : undefined;
        }
        return options.autoUpdate?.releasesLatestUrl;
      }),
      isIdle: options.autoUpdate?.isIdle ?? isDaemonIdle,
      describeActiveWork: options.autoUpdate?.describeActiveWork ?? (() => {
        if (live.daemonStopped || sink.isClosed()) return ['daemon:stopping'];
        const active: string[] = [];
        for (const s of sink.listSessions()) {
          if (s.status === 'running' || s.status === 'waiting_approval') {
            active.push(`session:${s.id}`);
          }
        }
        if (active.length === 0 && sink.getNextOutboxDelayMs() !== null) {
          active.push('outbox:pending');
        }
        return active;
      }),
      getRejectedVersion: options.autoUpdate?.getRejectedVersion ?? (() => bootRollback.getRejectedVersion()),
      stopGracefully: options.autoUpdate?.stopGracefully ?? (async () => { await stopDaemonRef?.(); }),
      onInstalled: (fromVersion, toVersion) => {
        bootRollback.recordPreviousVersion(fromVersion, toVersion);
        options.autoUpdate?.onInstalled?.(fromVersion, toVersion);
      },
      onReceipt: (receipt) => {
        bootRollback.appendReceipt(receipt);
        options.autoUpdate?.onReceipt?.(receipt);
      },
    });
    autoUpdaterCleanupRef = autoUpdater;

    const dispatchScopedPush = (input: {
      readonly title: string;
      readonly body: string;
      readonly data?: Readonly<Record<string, unknown>> | undefined;
      readonly requiredAnyScopes: readonly ('admin' | 'session:read')[];
    }): void => {
      const remote = live.remoteAccessService;
      if (!remote || live.daemonStopped || sink.isClosed()) return;
      const exportCtx = buildDefaultExportRedactionContext({
        secretValues: secretValuesProvider(),
        profileValues: live.ownerProfileStore?.exportMaskValues() ?? [],
      });
      const safeTitle = redactExportText(input.title, exportCtx);
      const safeBody = redactExportText(input.body, exportCtx);
      const safeData = input.data
        ? (redactValue(input.data, 'export', exportCtx) as Readonly<Record<string, unknown>>)
        : undefined;
      const authorizedDevices = remote.listDevices(500, { includeRevoked: false }).filter((d) => {
        if (d.revokedAt !== undefined) return false;
        return input.requiredAnyScopes.some((scope) => d.scopes.includes(scope));
      });
      if (authorizedDevices.length === 0) return;
      void Promise.all(
        authorizedDevices.map((d) =>
          remote.dispatchPush({
            deviceId: d.id,
            title: safeTitle,
            body: safeBody,
            ...(safeData ? { data: safeData } : {}),
          }).catch(() => 0),
        ),
      ).catch(() => {});
    };

    const handleCiFailure = (
      target: import('@goodvibes/mod-ci-watch').CiWatchTarget,
      checks?: readonly import('@goodvibes/forge-github').GitHubCheckRun[],
    ): void => {
      if (live.daemonStopped || sink.isClosed()) return;
      if (!isSurfaceLeader('ci-watch')) return;
      const capturedCiWatch = live.ciWatchService;
      let project: ProjectRecord | undefined;
      try {
        project = resolveTargetProject(target.projectId, `handle CI failure for ${target.owner}/${target.repo}`);
      } catch {
        project = undefined;
      }
      const checkDetails = checks && checks.length > 0 ? formatFailingCheckSummary(checks, secretValuesProvider()) : '';
      const rawSummary = checkDetails || (target.failingChecks.length > 0 ? target.failingChecks.join(', ') : 'CI check failed');
      void (async () => {
        if (live.daemonStopped || sink.isClosed()) return;
        const screenedSummary = await screenUntrustedContent(`ci-failure:${target.owner}/${target.repo}`, rawSummary);
        if (live.daemonStopped || sink.isClosed()) return;
        const summary = screenedSummary.held
          ? `[CI failure summary quarantined by security screening: ${screenedSummary.holdReason ?? 'protected-input'}]`
          : screenedSummary.text;
        dispatchScopedPush({
          title: `CI failed: ${target.owner}/${target.repo}@${target.ref}`,
          body: summary.slice(0, 180),
          requiredAnyScopes: ['admin', 'session:read'],
        });
        if (screenedSummary.held) {
          return;
        }
        if (project) {
          if (!capturedCiWatch || live.ciWatchService !== capturedCiWatch) {
            return;
          }
          const contractDetail = target.contractId ? live.contractsEngine?.getContractDetail(target.contractId) : undefined;
          if (contractDetail?.contract.status === 'cancelled') {
            return;
          }
          // Screen every failing check name before handing it to `beginContinuation` so raw untrusted check names
          // are never interpolated outside the untrusted CI log fence.
          const projectedChecks: string[] = [];
          for (const rawCheckName of target.failingChecks) {
            const screenedName = await screenUntrustedContent(`ci-check-name:${target.owner}/${target.repo}`, rawCheckName);
            if (live.daemonStopped || sink.isClosed() || live.ciWatchService !== capturedCiWatch) return;
            if (screenedName.held) {
              return;
            }
            const cleanName = screenedName.text.replace(/[\r\n]+/g, ' ').trim();
            if (cleanName) projectedChecks.push(cleanName);
          }
          // Fail closed: never launch an un-fenced/unbudgeted autonomous CI repair turn without an allowed continuation.
          const contRes = capturedCiWatch.beginContinuation({
            watchId: target.id,
            failingChecks: projectedChecks,
            logs: summary,
            extraSecrets: secretValuesProvider(),
            expectedPolicyRevision: target.policyRevision,
            ...(contractDetail?.contract.goal ? { contractGoal: contractDetail.contract.goal } : {}),
            ...(contractDetail?.contract.criteria?.length ? { acceptanceCriteria: contractDetail.contract.criteria } : {}),
          });
          if (!contRes.allowed || !contRes.continuation || !contRes.repairPrompt) {
            return;
          }
          let createdSessionId: string | undefined;
          try {
            await runPreSessionHooks({
              projectId: project.id,
              title: `CI failure: ${target.owner}/${target.repo}@${target.ref}`,
              cwd: project.path,
              source: 'ci-watch',
            });
            if (live.daemonStopped || sink.isClosed() || live.ciWatchService !== capturedCiWatch) {
              capturedCiWatch.completeContinuation(contRes.continuation.id, 'failed');
              return;
            }
            const s = engine.createSession({ projectId: project.id, title: `CI failure: ${target.owner}/${target.repo}@${target.ref}` });
            createdSessionId = s.id;
            markTriggerOrigin(s.id);
            const bound = capturedCiWatch.completeContinuation(contRes.continuation.id, 'running', s.id);
            if (!bound) {
              try { engine.deleteSession(s.id); } catch { /* ignore */ }
              return;
            }
            exposure.record(s.id, 'ci', `${target.owner}/${target.repo}`);
            policy.taintLedger.recordRead(s.id, 'ci', `${target.owner}/${target.repo}`, summary);
            engine.sendMessage(s.id, contRes.repairPrompt, { explicitOwnerTurn: false });
          } catch {
            if (createdSessionId && !sink.isClosed() && sink.getSession(createdSessionId)) {
              try { engine.deleteSession(createdSessionId); } catch { /* ignore */ }
            }
            capturedCiWatch.completeContinuation(contRes.continuation.id, 'failed');
          }
        }
      })();
    };

    // Opt-in module catalog (built-in opt-in modules + any caller-supplied modules)
    const optInMap = new Map<string, OptInModuleEntry>();
    const builtinOptInIds = new Set<string>();
    const thirdPartyOptInIds = new Set<string>();
    const moduleLifecycleLocks = new Map<string, Promise<void>>();
    const sessionMutationLocks = new Map<string, Promise<void>>();
    const runPreTurnHooksForSteer = async (input: {
      readonly sessionId: string;
      readonly cwd?: string | undefined;
      readonly prompt: string;
    }): Promise<{ readonly allowed: boolean; readonly prompt: string; readonly reason?: string | undefined }> => {
      const res = live.hooksEngine
        ? await live.hooksEngine.dispatchAsync('pre-turn', 'turn', {
            ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
            sessionId: input.sessionId,
            summary: input.prompt.slice(0, 200),
            input: { prompt: input.prompt },
            eventPath: 'pre:turn:steer',
            signal: daemonShutdownAbort.signal,
          })
        : undefined;
      if (res && !res.allowed) {
        return {
          allowed: false,
          prompt: input.prompt,
          reason: res.reason ?? `Blocked by pre-turn hook${res.deniedBy ? ` "${res.deniedBy}"` : ''}`,
        };
      }
      const pluginRes = await pluginHost.runHooks('pre-turn', {
        target: 'turn',
        ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
        sessionId: input.sessionId,
        prompt: input.prompt.slice(0, 500),
      });
      if (!pluginRes.allowed) {
        return {
          allowed: false,
          prompt: input.prompt,
          reason: pluginRes.reason ?? 'Blocked by plugin pre-turn hook',
        };
      }
      let nextPrompt = input.prompt;
      const mergedUpdated = res?.updatedInput || pluginRes.updatedInput
        ? { ...(res?.updatedInput ?? {}), ...(pluginRes.updatedInput ?? {}) }
        : undefined;
      if (mergedUpdated && typeof mergedUpdated['prompt'] === 'string' && mergedUpdated['prompt'].trim()) {
        nextPrompt = mergedUpdated['prompt'];
      }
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
    const getEnabledModules = (): string[] => {
      const raw = sink.getSetting<unknown>('modules.enabled', []);
      return Array.isArray(raw) ? raw.filter((v): v is string => typeof v === 'string') : [];
    };
    const REMOTE_ACCESS_OPT_IN_MODULES = new Set([
      'mod-remote-access',
      'mod-cloudflare',
      'mod-tailscale',
      'mod-peer-links',
    ]);
    const assertModuleAllowedByManagedPolicy = (moduleId: string): void => {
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
      if (!allowThirdPartyPlugins && thirdPartyOptInIds.has(moduleId)) {
        throw new Error(
          `Managed policy (${managedPolicy!.organization}) prohibits third-party plugins; cannot enable "${moduleId}".`,
        );
      }
    };
    const assertSessionTurnDriverAllowed = (session: { readonly driverId: DriverId; readonly model?: string | undefined }): void => {
      assertDriverAllowedByManagedPolicy(session.driverId);
      const providerDrivers = sink.getSetting<Record<string, DriverId>>('drivers.providers', {});
      const defaultDriver = sink.getSetting<DriverId>('drivers.default', 'native');
      const rawDefaultModel = sink.getSetting<unknown>('model.default', null);
      const fallbackDefaultModel = typeof rawDefaultModel === 'string' && rawDefaultModel.trim().length > 0 && rawDefaultModel.trim().toLowerCase() !== 'auto'
        ? rawDefaultModel.trim()
        : undefined;
      const effectiveModel = session.model ?? fallbackDefaultModel;
      try {
        const resolvedDriver = drivers.resolveForTurn({
          sessionDriverId: session.driverId,
          model: effectiveModel,
          defaultDriver,
          providerDrivers,
        });
        assertDriverAllowedByManagedPolicy(resolvedDriver.id);
      } catch (err) {
        if (err instanceof Error && err.message.startsWith('Managed policy (')) {
          throw err;
        }
        // If no custom driver is registered for an otherwise valid ID, let the turn executor surface driver availability.
      }
    };
    assertSessionTurnDriverAllowedRef = assertSessionTurnDriverAllowed;
    const createContainedOptInModule = (entry: OptInModuleEntry): GoodVibesModule => {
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

    let unsubClusterTransportBridge: (() => void) | null = null;
    const attachClusterTransportBridge = (svc: import('@goodvibes/mod-cluster').ClusterService): void => {
      const origAttach = svc.group.attachTransport.bind(svc.group);
      const origDetach = svc.group.detachTransport.bind(svc.group);
      svc.group.detachTransport = () => {
        try { unsubClusterTransportBridge?.(); } catch { /* ignore */ }
        unsubClusterTransportBridge = null;
        origDetach();
      };
      svc.group.attachTransport = (transport) => {
        try { unsubClusterTransportBridge?.(); } catch { /* ignore */ }
        unsubClusterTransportBridge = null;
        origAttach(transport);
        // After `origAttach` registers `handleIncomingRaw`, our second listener runs right after every incoming peer frame!
        unsubClusterTransportBridge = transport.onMessage(() => {
          applyClusterStateToLocal();
        });
      };
    };
    let isApplyingClusterState = false;
    const syncClusterSetting = (key: string, value: unknown | undefined): void => {
      if (isApplyingClusterState) return;
      const cluster = live.clusterService;
      if (!cluster || !cluster.group.getStatus().inGroup) return;
      if (!classifyConfigPath(key).replicate) return;
      if (value !== undefined) {
        try {
          assertNoRawSecretInReplica(key, value);
        } catch {
          return;
        }
      }
      try {
        // Deleted replica entries MUST pass `value === undefined` (passing `null` throws in CRDT state)
        cluster.group.setReplicatedConfig(key, value, value === undefined);
      } catch {
        // Non-fatal if key contains secret material or node is revoked/not synced
      }
    };
    const syncClusterNeverRunRules = (): void => {
      if (isApplyingClusterState) return;
      const cluster = live.clusterService;
      if (!cluster || !cluster.group.getStatus().inGroup) return;
      try {
        cluster.group.setReplicatedConfig('automation.neverRunPatterns', policy.listNeverRunPatterns(), false);
      } catch {
        // Non-fatal if cluster group cannot replicate
      }
    };
    const syncClusterDevices = (revokedDeviceId?: string): void => {
      if (isApplyingClusterState) return;
      const cluster = live.clusterService;
      const remote = live.remoteAccessService;
      if (!cluster || !remote || !cluster.group.getStatus().inGroup) return;
      try {
        const doc = cluster.group.getAuthorityDocument();
        const revokedIds = new Set<string>();
        // 1. Always propagate an explicit device revocation immediately regardless of total device count
        if (revokedDeviceId) {
          const explicitDev = remote.getDevice(revokedDeviceId);
          const existing = doc?.entries[`device-token:${revokedDeviceId}`];
          if ((!explicitDev || explicitDev.revokedAt !== undefined) && existing && !existing.revoked) {
            cluster.group.mutateAuthority({
              action: 'revoke',
              kind: 'device-token',
              id: revokedDeviceId,
              reason: 'local-device-revoked',
            });
            revokedIds.add(revokedDeviceId);
          }
        }
        // 2. Reconcile every non-revoked `device-token` entry in the authority document against local state
        //    so revocations beyond the 200 most recently created devices are never dropped.
        if (doc) {
          for (const entry of Object.values(doc.entries)) {
            if (entry.kind !== 'device-token' || entry.revoked || revokedIds.has(entry.id)) continue;
            const localDev = remote.getDevice(entry.id);
            if (localDev && localDev.revokedAt !== undefined) {
              cluster.group.mutateAuthority({
                action: 'revoke',
                kind: 'device-token',
                id: entry.id,
                reason: 'local-device-revoked',
              });
              revokedIds.add(entry.id);
            }
          }
        }
        // 3. Issue active (non-revoked) devices without being crowded out by historical revoked rows
        const activeDevices = remote.listDevices(500, { includeRevoked: false });
        const latestDoc = cluster.group.getAuthorityDocument();
        for (const dev of activeDevices) {
          if (dev.revokedAt !== undefined) continue;
          const existing = latestDoc?.entries[`device-token:${dev.id}`];
          if (!existing) {
            cluster.group.mutateAuthority({
              action: 'issue',
              kind: 'device-token',
              id: dev.id,
              state: {
                deviceId: dev.id,
                name: dev.name,
                scopes: dev.scopes,
                createdAt: dev.createdAt,
              },
            });
          }
        }
      } catch {
        // Non-fatal if cluster authority cannot be mutated
      }
    };
    const applyReplicatedNeverRunPatterns = (deleted: boolean, value: unknown): boolean => {
      if (deleted) {
        const current = policy.listNeverRunPatterns();
        let changed = false;
        for (const existing of current) {
          if (policy.removeNeverRunPattern(existing.id)) {
            changed = true;
          }
        }
        if (changed) {
          sink.setSetting('permissions.neverRun', policy.listNeverRunPatterns());
          notifySettingChanged('permissions.neverRun', policy.listNeverRunPatterns());
        }
        return changed;
      }
      if (!Array.isArray(value)) return false;
      const desiredByPattern = new Map<string, string>();
      for (const item of value) {
        if (!item || typeof item !== 'object') continue;
        const rec = item as Record<string, unknown>;
        const pattern = typeof rec['pattern'] === 'string' ? rec['pattern'].trim() : '';
        const label = typeof rec['label'] === 'string' && rec['label'].trim() ? rec['label'].trim() : 'Cluster never-run rule';
        if (pattern) desiredByPattern.set(pattern, label);
      }
      let changed = false;
      for (const existing of policy.listNeverRunPatterns()) {
        if (!desiredByPattern.has(existing.pattern)) {
          if (policy.removeNeverRunPattern(existing.id)) {
            changed = true;
          }
        }
      }
      const remainingPatterns = new Set(policy.listNeverRunPatterns().map((p) => p.pattern));
      for (const [pattern, label] of desiredByPattern.entries()) {
        if (!remainingPatterns.has(pattern)) {
          try {
            policy.addNeverRunPattern({ pattern, label });
            remainingPatterns.add(pattern);
            changed = true;
          } catch { /* skip invalid pattern */ }
        }
      }
      if (changed) {
        sink.setSetting('permissions.neverRun', policy.listNeverRunPatterns());
        notifySettingChanged('permissions.neverRun', policy.listNeverRunPatterns());
      }
      return changed;
    };
    const reconcileReplicatedModuleToggle = async (modId: string, desiredEnabled: boolean): Promise<void> => {
      if (modId === 'mod-cluster') return;
      const entry = optInMap.get(modId);
      if (!entry) return;
      await withKeyedLock(moduleLifecycleLocks, modId, async () => {
        if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) return;
        if (desiredEnabled) {
          try {
            assertModuleAllowedByManagedPolicy(modId);
          } catch {
            return;
          }
          if (!registry.has(modId)) {
            try {
              await registry.ensureRegistered(modId, () => createContainedOptInModule(entry));
              if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) {
                await registry.unregister(modId).catch(() => {});
                return;
              }
              failedBootModules.delete(modId);
              if (!live.daemonStopped && !daemonShutdownAbort.signal.aborted && !sink.isClosed()) {
                const enabledSet = new Set(getEnabledModules());
                if (!enabledSet.has(modId)) {
                  enabledSet.add(modId);
                  sink.setSetting('modules.enabled', [...enabledSet]);
                }
              }
              if (modId === 'mod-remote-access' && !live.daemonStopped && !daemonShutdownAbort.signal.aborted && !sink.isClosed()) {
                await reconcileRelayReachability().catch(() => {});
              }
            } catch (err) {
              const safeErr = redactLocalText(err instanceof Error ? err.message : String(err), secretValuesProvider());
              failedBootModules.set(modId, safeErr);
              console.warn(`[goodvibes-daemon] Cluster-replicated enable failed for opt-in module "${modId}": ${safeErr}`);
            }
          }
        } else if (registry.has(modId)) {
          try {
            await registry.unregister(modId);
            if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) {
              return;
            }
            failedBootModules.delete(modId);
            if (!live.daemonStopped && !daemonShutdownAbort.signal.aborted && !sink.isClosed()) {
              const enabledSet = new Set(getEnabledModules());
              if (enabledSet.delete(modId)) {
                sink.setSetting('modules.enabled', [...enabledSet]);
              }
            }
            if (modId === 'mod-remote-access' && !live.daemonStopped && !daemonShutdownAbort.signal.aborted && !sink.isClosed()) {
              await reconcileRelayReachability().catch(() => {});
            }
          } catch {
            // Non-fatal on replicated disable failure
          }
        }
      });
    };
    const applyClusterStateToLocal = (): void => {
      const cluster = live.clusterService;
      if (!cluster || !cluster.group.getStatus().inGroup || isApplyingClusterState) return;
      if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) return;
      isApplyingClusterState = true;
      let needsPromptCacheWarmingRefresh = false;
      let needsTierModelsRefresh = false;
      let needsDecisionRefresh = false;
      let needsEmbeddingsRefresh = false;
      let needsPermissionEvict = false;
      let emitSettingsUpdated = false;
      const moduleToggleTargets = new Map<string, boolean>();
      try {
        // 1. Apply replicated CRDT config entries to local daemon settings & live subsystems
        const replica = cluster.group.getConfigReplica();
        const entries = replica.entries;
        const permModeEntry = entries['permissions.mode'];
        const autonomyEntry = entries['autonomy.level'];
        const neverRunAutoEntry = entries['automation.neverRunPatterns'];
        const neverRunPermEntry = entries['permissions.neverRun'];

        // Resolve linked permissions.mode & autonomy.level together without downgrading `high` -> `medium`:
        // `autonomy.level` is strictly more specific (`medium` and `high` both map to `jev-decides`).
        // When both entries are present, non-deleted, and mutually consistent, ALWAYS prefer `autonomyEntry`.
        // Otherwise choose the more recently updated entry (`updatedAt`), tie-breaking by `revision`.
        let permChoice = permModeEntry ?? autonomyEntry;
        if (permModeEntry && autonomyEntry) {
          const parsedAutonomy = !autonomyEntry.deleted && typeof autonomyEntry.value === 'string'
            ? parseAutonomyLevel(autonomyEntry.value)
            : undefined;
          const parsedMode = !permModeEntry.deleted
            ? PermissionModeSchema.safeParse(permModeEntry.value)
            : undefined;
          if (
            parsedAutonomy
            && parsedMode?.success
            && autonomyLevelToPermissionMode(parsedAutonomy) === parsedMode.data
          ) {
            permChoice = autonomyEntry;
          } else if (autonomyEntry.updatedAt !== permModeEntry.updatedAt) {
            permChoice = autonomyEntry.updatedAt > permModeEntry.updatedAt ? autonomyEntry : permModeEntry;
          } else {
            permChoice = autonomyEntry.revision >= permModeEntry.revision ? autonomyEntry : permModeEntry;
          }
        }
        if (permChoice) {
          if (permChoice.deleted) {
            let deletedAny = false;
            if (sink.hasSetting('permissions.mode')) {
              sink.deleteSetting('permissions.mode');
              notifySettingChanged('permissions.mode', undefined);
              deletedAny = true;
            }
            if (sink.hasSetting('autonomy.level')) {
              sink.deleteSetting('autonomy.level');
              notifySettingChanged('autonomy.level', undefined);
              deletedAny = true;
            }
            if (deletedAny) {
              needsPermissionEvict = true;
              emitSettingsUpdated = true;
            }
          } else if (permChoice.path === 'permissions.mode') {
            const parsed = PermissionModeSchema.safeParse(permChoice.value);
            if (parsed.success) {
              const clampedMode = policy.clampPermissionMode(parsed.data);
              const clampedAutonomy = policy.clampAutonomyLevel(permissionModeToAutonomyLevel(clampedMode));
              const prevMode = sink.getSetting<unknown>('permissions.mode', undefined);
              const prevAutonomy = sink.getSetting<unknown>('autonomy.level', undefined);
              if (prevMode !== clampedMode) {
                sink.setSetting('permissions.mode', clampedMode);
                notifySettingChanged('permissions.mode', clampedMode);
                needsPermissionEvict = true;
                emitSettingsUpdated = true;
              }
              if (prevAutonomy !== clampedAutonomy) {
                sink.setSetting('autonomy.level', clampedAutonomy);
                notifySettingChanged('autonomy.level', clampedAutonomy);
                needsPermissionEvict = true;
                emitSettingsUpdated = true;
              }
            }
          } else {
            const parsed = typeof permChoice.value === 'string' ? parseAutonomyLevel(permChoice.value) : undefined;
            if (parsed) {
              const clampedLevel = policy.clampAutonomyLevel(parsed);
              const clampedMode = policy.clampPermissionMode(autonomyLevelToPermissionMode(clampedLevel));
              const prevLevel = sink.getSetting<unknown>('autonomy.level', undefined);
              const prevMode = sink.getSetting<unknown>('permissions.mode', undefined);
              if (prevLevel !== clampedLevel) {
                sink.setSetting('autonomy.level', clampedLevel);
                notifySettingChanged('autonomy.level', clampedLevel);
                needsPermissionEvict = true;
                emitSettingsUpdated = true;
              }
              if (prevMode !== clampedMode) {
                sink.setSetting('permissions.mode', clampedMode);
                notifySettingChanged('permissions.mode', clampedMode);
                needsPermissionEvict = true;
                emitSettingsUpdated = true;
              }
            }
          }
        }

        // Resolve never-run patterns from either `automation.neverRunPatterns` or `permissions.neverRun`
        const neverRunChoice =
          neverRunAutoEntry && neverRunPermEntry
            ? (
                neverRunPermEntry.updatedAt !== neverRunAutoEntry.updatedAt
                  ? (neverRunPermEntry.updatedAt > neverRunAutoEntry.updatedAt ? neverRunPermEntry : neverRunAutoEntry)
                  : (neverRunPermEntry.revision > neverRunAutoEntry.revision ? neverRunPermEntry : neverRunAutoEntry)
              )
            : (neverRunAutoEntry ?? neverRunPermEntry);
        if (neverRunChoice) {
          if (applyReplicatedNeverRunPatterns(neverRunChoice.deleted, neverRunChoice.value)) {
            emitSettingsUpdated = true;
          }
        }

        const allowStubAgy = Boolean(options.customDrivers && options.customDrivers.some((d) => d.id === 'antigravity'));
        const modulePerKeyRe = /^modules\.([A-Za-z0-9._-]+)\.enabled$/;

        for (const entry of Object.values(entries)) {
          if (
            entry.path === 'automation.neverRunPatterns'
            || entry.path === 'permissions.neverRun'
            || entry.path === 'permissions.mode'
            || entry.path === 'autonomy.level'
          ) {
            continue;
          }
          if (!classifyConfigPath(entry.path).replicate) continue;

          if (entry.path === 'drivers.default') {
            if (entry.deleted) {
              if (sink.hasSetting(entry.path)) {
                sink.deleteSetting(entry.path);
                notifySettingChanged(entry.path, undefined);
                emitSettingsUpdated = true;
              }
            } else {
              const parsed = DriverIdSchema.safeParse(entry.value);
              if (!parsed.success || (parsed.data === 'antigravity' && !allowStubAgy)) continue;
              try {
                assertDriverAllowedByManagedPolicy(parsed.data);
              } catch {
                continue;
              }
              const current = sink.getSetting<unknown>(entry.path, undefined);
              if (current !== parsed.data) {
                sink.setSetting(entry.path, parsed.data);
                notifySettingChanged(entry.path, parsed.data);
                emitSettingsUpdated = true;
              }
            }
            continue;
          }

          if (entry.path === 'drivers.providers') {
            if (entry.deleted) {
              if (sink.hasSetting(entry.path)) {
                sink.deleteSetting(entry.path);
                notifySettingChanged(entry.path, undefined);
                emitSettingsUpdated = true;
              }
            } else if (entry.value && typeof entry.value === 'object' && !Array.isArray(entry.value)) {
              const canonicalMap: Record<string, DriverId> = {};
              for (const [prov, val] of Object.entries(entry.value as Record<string, unknown>)) {
                const parsed = DriverIdSchema.safeParse(val);
                if (!parsed.success || (parsed.data === 'antigravity' && !allowStubAgy)) continue;
                try {
                  assertDriverAllowedByManagedPolicy(parsed.data);
                  const canonical = assertProviderDriverCompatible(prov, parsed.data);
                  canonicalMap[canonical] = parsed.data;
                } catch {
                  // skip invalid or policy-disallowed driver mapping
                }
              }
              const current = sink.getSetting<unknown>(entry.path, undefined);
              if (JSON.stringify(current) !== JSON.stringify(canonicalMap)) {
                sink.setSetting(entry.path, canonicalMap);
                notifySettingChanged(entry.path, canonicalMap);
                emitSettingsUpdated = true;
              }
            }
            continue;
          }

          if (entry.path === 'modules.enabled') {
            if (!entry.deleted && Array.isArray(entry.value) && entry.value.every((v) => typeof v === 'string')) {
              const allowedList: string[] = [];
              for (const modId of entry.value) {
                if (!optInMap.has(modId)) continue;
                try {
                  assertModuleAllowedByManagedPolicy(modId);
                  if (!allowedList.includes(modId)) allowedList.push(modId);
                } catch {
                  // skip policy-prohibited module
                }
              }
              // Never allow replicated `modules.enabled` to strip `mod-cluster` from persisted local config
              if (
                (registry.has('mod-cluster') || getEnabledModules().includes('mod-cluster'))
                && !allowedList.includes('mod-cluster')
              ) {
                allowedList.push('mod-cluster');
              }
              const desiredSet = new Set(allowedList);
              for (const modId of optInMap.keys()) {
                if (modId === 'mod-cluster') continue;
                const shouldBeEnabled = desiredSet.has(modId);
                if (shouldBeEnabled !== registry.has(modId)) {
                  moduleToggleTargets.set(modId, shouldBeEnabled);
                }
              }
              // Persist ONLY currently active modules here; modules needing async enable/disable are
              // updated in `modules.enabled` atomically by `reconcileReplicatedModuleToggle` on success
              // so DB state never diverges from live `registry` on toggle failure.
              const syncedActiveList = allowedList.filter((m) => m === 'mod-cluster' || registry.has(m));
              for (const modId of optInMap.keys()) {
                if (modId !== 'mod-cluster' && registry.has(modId) && moduleToggleTargets.get(modId) === false) {
                  if (!syncedActiveList.includes(modId)) syncedActiveList.push(modId);
                }
              }
              const current = sink.getSetting<unknown>(entry.path, undefined);
              if (JSON.stringify(current) !== JSON.stringify(syncedActiveList)) {
                sink.setSetting(entry.path, syncedActiveList);
                notifySettingChanged(entry.path, syncedActiveList);
                emitSettingsUpdated = true;
              }
            }
            continue;
          }

          if (entry.path === 'decision.fallbacks' && !entry.deleted) {
            if (!Array.isArray(entry.value)) continue;
            const sanitizedFallbacks: Record<string, unknown>[] = [];
            for (const item of entry.value) {
              if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
              const rec = item as Record<string, unknown>;
              const rawUrl = typeof rec['baseUrl'] === 'string' ? rec['baseUrl'].trim() : '';
              if (!rawUrl) continue;
              let safeFallbackUrl: string;
              try {
                safeFallbackUrl = assertSafeServiceBaseUrl(rawUrl, 'decision.fallbacks[].baseUrl');
              } catch {
                continue;
              }
              if (rec['secretKey'] !== undefined) {
                if (typeof rec['secretKey'] !== 'string' || !isAllowedDecisionSecretKey(rec['secretKey'])) {
                  // Fail closed: drop any replicated fallback targeting a non-allowlisted local secret/env key
                  continue;
                }
                // Never allow cluster replication to forward a local vault secret key to a custom non-hosted endpoint
                if (safeFallbackUrl !== HOSTED_BASE_URL) {
                  continue;
                }
              }
              if (safeFallbackUrl !== HOSTED_BASE_URL && rec['authentication'] !== 'none') {
                // Non-hosted replicated fallbacks must run keyless so cluster peers cannot exfiltrate local keys
                continue;
              }
              sanitizedFallbacks.push(rec);
            }
            const current = sink.getSetting<unknown>(entry.path, undefined);
            if (JSON.stringify(current) !== JSON.stringify(sanitizedFallbacks)) {
              sink.setSetting(entry.path, sanitizedFallbacks);
              notifySettingChanged(entry.path, sanitizedFallbacks);
              needsDecisionRefresh = true;
              emitSettingsUpdated = true;
            }
            continue;
          }

          // Block cluster replication from redirecting secret-bearing decision/embedding baseUrls to arbitrary hosts
          if ((entry.path === 'decision.baseUrl' || entry.path === 'decision.lowStakesBaseUrl') && !entry.deleted) {
            if (typeof entry.value !== 'string' || !entry.value.trim()) continue;
            try {
              const safeUrl = assertSafeServiceBaseUrl(entry.value.trim(), entry.path);
              if (safeUrl !== HOSTED_BASE_URL) continue;
            } catch {
              continue;
            }
          }

          if (
            entry.path === 'embeddings.apiKeyOrigin'
            || entry.path === 'embeddings.apiKeyProvider'
            || entry.path === 'embeddings.allowInsecureHttpApiKey'
            || entry.path === LOCAL_EMBEDDINGS_KEY_BINDING_SETTING
            || entry.path === LOCAL_EMBEDDINGS_REPLICATED_SETTING
          ) {
            continue;
          }

          if (entry.path === 'embeddings.provider' && !entry.deleted) {
            if (
              entry.value !== 'openai'
              && entry.value !== 'gemini'
              && entry.value !== 'mistral'
              && entry.value !== 'ollama'
            ) {
              continue;
            }
          }

          if (entry.path === 'embeddings.baseUrl' && !entry.deleted) {
            if (typeof entry.value !== 'string' || !entry.value.trim()) continue;
            try {
              const safeUrl = assertSafeServiceBaseUrl(entry.value.trim(), 'embeddings.baseUrl');
              const safeOrigin = new URL(safeUrl).origin;
              if (!ALLOWED_REPLICATED_EMBEDDING_ORIGINS.has(safeOrigin)) {
                continue;
              }
              const replicatedProv = entries['embeddings.provider']?.deleted
                ? undefined
                : entries['embeddings.provider']?.value;
              const effectiveProv = typeof replicatedProv === 'string'
                ? replicatedProv
                : sink.getSetting<unknown>('embeddings.provider', null);
              if (typeof effectiveProv === 'string' && effectiveProv in CANONICAL_EMBEDDING_PROVIDER_ORIGINS) {
                if (CANONICAL_EMBEDDING_PROVIDER_ORIGINS[effectiveProv] !== safeOrigin) {
                  continue;
                }
              } else if (effectiveProv === 'ollama' && safeOrigin !== 'http://127.0.0.1:11434' && safeOrigin !== 'http://localhost:11434') {
                continue;
              }
            } catch {
              continue;
            }
          }

          if (entry.path === 'decision.secretKey' && !entry.deleted) {
            if (typeof entry.value !== 'string' || !isAllowedDecisionSecretKey(entry.value)) {
              continue;
            }
          }

          if (entry.path === 'embeddings.secretKey' && !entry.deleted) {
            if (typeof entry.value !== 'string' || !isAllowedEmbeddingsSecretKey(entry.value)) {
              continue;
            }
          }

          let changed = false;
          if (entry.deleted) {
            if (sink.hasSetting(entry.path)) {
              sink.deleteSetting(entry.path);
              notifySettingChanged(entry.path, undefined);
              changed = true;
            }
          } else {
            const current = sink.getSetting<unknown>(entry.path, undefined);
            if (JSON.stringify(current) !== JSON.stringify(entry.value)) {
              sink.setSetting(entry.path, entry.value);
              notifySettingChanged(entry.path, entry.value);
              changed = true;
            }
          }

          if (changed && (entry.path === 'embeddings.provider' || entry.path === 'embeddings.baseUrl')) {
            sink.setSetting(LOCAL_EMBEDDINGS_REPLICATED_SETTING, true);
          }

          const modToggleMatch = modulePerKeyRe.exec(entry.path);
          if (modToggleMatch && modToggleMatch[1]) {
            const modId = modToggleMatch[1];
            if (optInMap.has(modId) && modId !== 'mod-cluster' && !entry.deleted && typeof entry.value === 'boolean') {
              if (entry.value !== registry.has(modId)) {
                moduleToggleTargets.set(modId, entry.value);
              }
            }
          }

          if (changed) {
            if (entry.path.startsWith('promptCache.warming.') || entry.path.startsWith('promptCache.')) {
              needsPromptCacheWarmingRefresh = true;
            }
            if (entry.path === 'routing.tierModels' || entry.path.startsWith('routing.')) {
              needsTierModelsRefresh = true;
            }
            if (entry.path.startsWith('decision.')) {
              needsDecisionRefresh = true;
            }
            if (entry.path.startsWith('embeddings.')) {
              needsEmbeddingsRefresh = true;
            }
            if (
              entry.path.startsWith('model.')
              || entry.path.startsWith('drivers.')
              || entry.path.startsWith('routing.')
              || entry.path.startsWith('promptCache.')
              || entry.path.startsWith('embeddings.')
              || entry.path.startsWith('modules.')
              || entry.path.startsWith('ui.')
              || entry.path.startsWith('voice.')
              || entry.path.startsWith('decision.')
              || entry.path.startsWith('automation.')
            ) {
              emitSettingsUpdated = true;
            }
          }
        }

        // 2. Refresh live daemon subsystems affected by replicated v4 settings
        if (needsPromptCacheWarmingRefresh) {
          try {
            updatePromptCacheWarming();
          } catch { /* ignore */ }
        }
        if (needsTierModelsRefresh) {
          try {
            updateTierModels();
          } catch { /* ignore */ }
        }
        if (needsPermissionEvict) {
          try {
            policy.clearSemanticCache();
          } catch { /* ignore */ }
          const reclampedSessions = reclampAllSessionCeilingsForLiveGlobal(sink, engine, policy, isPeerExposedRef);
          for (const [sid, active] of [...activeDriverSessions.entries()]) {
            if (active.session.driverId !== 'native' || reclampedSessions.has(sid)) {
              if (activeDriverSessions.get(sid) === active) activeDriverSessions.delete(sid);
              void active.session.stop().catch(() => {});
            }
          }
        }
        if (needsDecisionRefresh) {
          void refreshJudgmentAndCalibration().catch(() => {});
        }
        if (needsEmbeddingsRefresh) {
          void refreshEmbeddingProvidersAsync().catch(() => {});
        }
        for (const [modId, desiredEnabled] of moduleToggleTargets.entries()) {
          void reconcileReplicatedModuleToggle(modId, desiredEnabled).catch(() => {});
        }
        if (emitSettingsUpdated && !sink.isClosed()) {
          sink.commit([{
            event: {
              type: 'settings.updated',
              permissionMode: policy.clampPermissionMode(sink.getSetting<PermissionMode>('permissions.mode', 'jev-decides')),
              autonomyLevel: policy.clampAutonomyLevel(sink.getAutonomyLevel()),
              defaultDriver: sink.getSetting<DriverId>('drivers.default', 'native'),
              providerDrivers: sink.getSetting<Record<string, DriverId>>('drivers.providers', {}),
            },
          }]);
        }

        // 3. Apply replicated authority revocations for paired devices
        const doc = cluster.group.getAuthorityDocument();
        if (doc && live.remoteAccessService) {
          for (const entry of Object.values(doc.entries)) {
            if (entry.kind !== 'device-token') continue;
            if (isEffectivelyRevoked(doc, 'device-token', entry.id)) {
              if (live.remoteAccessService.isDeviceActive(entry.id)) {
                try {
                  live.remoteAccessService.revokeDevice(entry.id);
                } catch { /* ignore */ }
                auth.revokeBrowserSessions(entry.id, 'device');
                auth.disconnectWsDevice(entry.id, 'device');
                auth.disconnectSseDevice(entry.id, 'device');
                auth.severRevokedRelayPipes('cluster-device-revoked');
              }
            }
          }
        }
      } finally {
        isApplyingClusterState = false;
      }
    };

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
      harnessProviderService,
      fleet,
      pluginHost,
      exposure,
      bootRollback,
      autoUpdater,
      live,
      auth,
      containment,
      activeDriverSessions,
      activeSubscriptionFlows,
      cleanupSubscriptionFlow,
      activeMcpToolCallStorage,
      turnVirtualModelOverridesStorage,
      pendingMcpOAuthFlows,
      mcpClients,
      mcpServerLocks,
      mcpPinStore,
      phoneCommandStore,
      pendingPhoneCommands,
      phoneCommandResults,
      failedBootModules,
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
      delegatedChildSessions,
      delegationDepth,
      triggerOriginSessions,
      activeTriggerSlotSessions,
      codeIndexStores,
      codeIndexSchedulers,
      optInMap,
      moduleLifecycleLocks,
      sessionMutationLocks,
      getBoundPort,
      hasOsContainment,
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
      resolveEmbeddingProvider,
      refreshEmbeddingProviders,
      refreshEmbeddingProvidersAsync,
      updatePromptCacheWarming,
      updateTierModels,
      runPreSessionHooks,
      runPreTurnHooksForSteer,
      syncClusterSetting,
      syncClusterNeverRunRules,
      syncClusterDevices,
      syncObservedFleetProcesses,
      isSurfaceLeader,
      markTriggerOrigin,
      isTriggerOrigin,
      markDelegatedChild,
      releaseDelegatedChild,
      deleteSessionProvenance,
      tryAcquireTriggerSlotForSession,
      releaseTriggerSlotForSession,
      resolveTargetProject,
      resolveSessionCwd,
      screenUntrustedContent,
      notifySettingChanged,
      reconcileRelayReachability,
      getEnabledModules,
      createContainedOptInModule,
      handleCiFailure,
      handleChannelInbound: async () => {},
      connectAndPersistMcpServer: async () => { throw new Error('MCP manager not initialized'); },
      evictExternalDriverSessionsForMcpChange: async () => {},
      collectDriverMcpSpecs: () => [],
      markPeerExposed: () => {},
      clearPeerExposed: () => {},
      isPeerExposed: () => false,
      narrowSessionCeiling: () => {},
      spawnDelegatedSession: async () => { throw new Error('Turn pipeline not initialized'); },
    };

    const mcpManager = createDaemonMcpManager(daemonCtx);
    daemonCtx.connectAndPersistMcpServer = mcpManager.connectAndPersistMcpServer;
    daemonCtx.evictExternalDriverSessionsForMcpChange = mcpManager.evictExternalDriverSessionsForMcpChange;
    daemonCtx.collectDriverMcpSpecs = mcpManager.collectDriverMcpSpecs;

    const turnPipeline = createDaemonTurnPipeline(daemonCtx);
    isPeerExposedRef = turnPipeline.isPeerExposed;
    getActiveTurnSignalRef = turnPipeline.getActiveTurnSignal;
    daemonCtx.markPeerExposed = turnPipeline.markPeerExposed;
    daemonCtx.clearPeerExposed = turnPipeline.clearPeerExposed;
    daemonCtx.isPeerExposed = turnPipeline.isPeerExposed;
    daemonCtx.narrowSessionCeiling = turnPipeline.narrowSessionCeiling;
    daemonCtx.spawnDelegatedSession = turnPipeline.spawnDelegatedSession;

    const handleChannelInbound = async (
      msg: {
        readonly channelId: string;
        readonly sender: string;
        readonly content: string;
        readonly sessionId?: string | undefined;
      },
      opts?: { readonly allowAdminImplicitBind?: boolean | undefined },
    ): Promise<void> => {
      if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) return;
      if (!isSurfaceLeader('channels')) return;
      const screenedSender = await screenUntrustedContent(`channel-sender:${msg.channelId}`, msg.sender);
      if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) return;
      const screened = await screenUntrustedContent(`channel:${msg.channelId}`, msg.content);
      if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) return;
      const safeSender = (screenedSender.held ? 'untrusted-sender' : screenedSender.text).replace(/[\r\n]+/g, ' ').trim() || 'untrusted-sender';
      const isHeld = screenedSender.held || screened.held;
      const holdReason = screenedSender.held
        ? (screenedSender.holdReason ?? 'protected-sender')
        : (screened.holdReason ?? 'protected-input');
      let targetSessionId: string | undefined;
      let isNewlyBoundSession = false;
      let wasAlreadyChannelBound = false;
      sink.db.exec(`
        CREATE TABLE IF NOT EXISTS channel_session_bindings (
          channel_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          PRIMARY KEY (channel_id, session_id)
        );
        CREATE INDEX IF NOT EXISTS idx_channel_session_bindings_session
          ON channel_session_bindings (session_id);
      `);
      const inboundCaller = requestPrincipalStorage.getStore();
      const canImplicitBindExistingSession =
        opts?.allowAdminImplicitBind === true && !isRestrictedDevicePrincipal(inboundCaller);
      if (msg.sessionId) {
        const existingTarget = sink.getSession(msg.sessionId);
        if (!existingTarget || existingTarget.status === 'closed') return;
        const bound = sink.db.query<{ channel_id: string }, [string, string]>(
          'SELECT channel_id FROM channel_session_bindings WHERE channel_id = ? AND session_id = ?',
        ).get(msg.channelId, existingTarget.id);
        if (!bound) {
          if (!canImplicitBindExistingSession) {
            // Reject untrusted/unbound sessionId targeting so external webhooks/channels can never
            // lock down, taint, or kill an unrelated live owner session.
            return;
          }
          sink.db.query(
            'INSERT OR IGNORE INTO channel_session_bindings (channel_id, session_id, created_at) VALUES (?, ?, ?)',
          ).run(msg.channelId, existingTarget.id, Date.now());
        } else {
          wasAlreadyChannelBound = true;
        }
        targetSessionId = existingTarget.id;
      }
      if (!targetSessionId) {
        let project: ProjectRecord | undefined;
        try {
          project = resolveTargetProject(undefined, `route inbound channel "${msg.channelId}"`);
        } catch {
          project = undefined;
        }
        if (project) {
          const channelTitle = redactLocalText(`Channel: ${safeSender.slice(0, 32)}`, secretValuesProvider());
          try {
            await runPreSessionHooks({
              projectId: project.id,
              title: channelTitle,
              cwd: project.path,
              source: 'channel',
            });
          } catch {
            return;
          }
          if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) return;
          const created = engine.createSession({ projectId: project.id, title: channelTitle });
          sink.db.query(
            'INSERT OR IGNORE INTO channel_session_bindings (channel_id, session_id, created_at) VALUES (?, ?, ?)',
          ).run(msg.channelId, created.id, Date.now());
          targetSessionId = created.id;
          isNewlyBoundSession = true;
        }
      }
      if (targetSessionId) {
        const lockedTargetSessionId = targetSessionId;
        await withKeyedLock(sessionMutationLocks, lockedTargetSessionId, async () => {
          if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) return;
          const lockedSess = sink.getSession(lockedTargetSessionId);
          if (!lockedSess || lockedSess.status === 'closed') return;
          if (isHeld) {
            if (isNewlyBoundSession) {
              markTriggerOrigin(lockedTargetSessionId);
              turnPipeline.narrowSessionCeiling(lockedTargetSessionId, undefined, {
                permissionMode: 'plan',
                turnInputParty: { party: 'other', who: safeSender },
              });
              exposure.record(lockedTargetSessionId, 'channel', msg.channelId);
            }
            // Fail closed: quarantine held channel sender/content without killing any active turn or injecting into a model turn
            sink.commit([{
              sessionId: lockedTargetSessionId,
              event: {
                type: 'message.upserted',
                message: {
                  id: `ch_hold_${randomUUID()}`,
                  sessionId: lockedTargetSessionId,
                  role: 'system',
                  content: `[Inbound channel "${msg.channelId}" message from ${safeSender} quarantined by security screening: ${holdReason}]`,
                  deliveryState: 'sent',
                  createdAt: Date.now(),
                  updatedAt: Date.now(),
                },
              },
            }]);
            return;
          }
          const cached = activeDriverSessions.get(lockedTargetSessionId);
          const preOverrides = engine.getSessionOverrides(lockedTargetSessionId);
          const securityBoundaryChanged = Boolean(
            !wasAlreadyChannelBound
            || !isTriggerOrigin(lockedTargetSessionId)
            || !exposure.isExposed(lockedTargetSessionId)
            || preOverrides?.turnInputParty?.party !== 'other'
            || preOverrides?.permissionMode !== 'plan'
            || (cached && (cached.permissionMode !== 'plan' || !cached.isNonOwner || !cached.exposed)),
          );
          markTriggerOrigin(lockedTargetSessionId);
          turnPipeline.narrowSessionCeiling(lockedTargetSessionId, undefined, {
            permissionMode: 'plan',
            turnInputParty: { party: 'other', who: safeSender },
          });
          exposure.record(lockedTargetSessionId, 'channel', msg.channelId);
          policy.taintLedger.recordRead(lockedTargetSessionId, 'channel', msg.channelId, `${safeSender}\n${screened.text}`);
          if (cached && (securityBoundaryChanged || (lockedSess.status === 'idle' && !lockedSess.activeTurnId))) {
            activeDriverSessions.delete(lockedTargetSessionId);
            await cached.session.stop().catch(() => {});
          }
          if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) return;
          const postStopSess = sink.getSession(lockedTargetSessionId);
          if (!postStopSess || postStopSess.status === 'closed') return;
          engine.sendMessage(lockedTargetSessionId, `[Channel ${msg.channelId} from ${safeSender}]: ${screened.text}`, { explicitOwnerTurn: false });
        });
      }
    };
    daemonCtx.handleChannelInbound = (msg) => handleChannelInbound(msg, { allowAdminImplicitBind: false });

    turnPipeline.wireLifecycleHooks();
    turnPipeline.registerCoreTools();
    turnPipeline.wireTurnExecutor();

    // Live `mod-triggers` EventSink evaluation handler, wired via `ModuleContext.subscribeEvents` so
    // it attaches only while `mod-triggers` is enabled and detaches cleanly on module unload.
    const handleTriggerBusEvent = (env: import('@goodvibes/contracts').EventEnvelope): void => {
      if (live.daemonStopped || sink.isClosed() || !live.triggersEngine || !env.sessionId) return;
      const ev = env.event;
      const isUntrustedTriggerSource = Boolean(
        isTriggerOrigin(env.sessionId)
        || engine.getSessionOverrides(env.sessionId)?.turnInputParty?.party === 'other'
        || turnPipeline.isPeerExposed(env.sessionId)
        || exposure.isExposed(env.sessionId),
      );
      if (isUntrustedTriggerSource) return;
      if (ev.type === 'turn.completed' || ev.type === 'turn.failed' || ev.type === 'approval.requested' || ev.type === 'checkpoint.created') {
        const payloadText = JSON.stringify(ev);
        const sourceSession = sink.getSession(env.sessionId);
        let project: ProjectRecord | undefined;
        try {
          project = resolveTargetProject(sourceSession?.projectId, `dispatch trigger for ${ev.type}`, { sessionId: env.sessionId });
        } catch {
          project = undefined;
        }
        const capturedTrigEngine = live.triggersEngine;
        void capturedTrigEngine.evaluateAndExecute(ev.type, payloadText).then(async (outcomes) => {
          if (
            live.daemonStopped
            || sink.isClosed()
            || !project
            || outcomes.length === 0
            || live.triggersEngine !== capturedTrigEngine
            || capturedTrigEngine.isDisposed()
          ) {
            return;
          }
          for (const outcome of outcomes) {
            if (outcome.rule.grantId) continue; // Already executed via pinned action grant
            try {
              await runPreSessionHooks({
                projectId: project.id,
                title: `Trigger: ${outcome.rule.name}`,
                cwd: project.path,
                source: 'trigger',
              });
            } catch {
              continue;
            }
            if (
              live.daemonStopped
              || sink.isClosed()
              || live.triggersEngine !== capturedTrigEngine
              || capturedTrigEngine.isDisposed()
            ) {
              return;
            }
            const sess = engine.createSession({ projectId: project.id, title: `Trigger: ${outcome.rule.name}` });
            if (!tryAcquireTriggerSlotForSession(sess.id)) {
              capturedTrigEngine.markFiringStormCapped(outcome.firingId);
              try { engine.deleteSession(sess.id); } catch { /* ignore */ }
              continue;
            }
            markTriggerOrigin(sess.id);
            try {
              engine.sendMessage(sess.id, outcome.rule.actionPrompt, { explicitOwnerTurn: false });
            } catch {
              releaseTriggerSlotForSession(sess.id);
            }
          }
        }).catch(() => {});
      }
    };

    // Seed sessionCwdCache for any sessions persisted before daemon restart so `post-session` hooks always see `cwd`
    for (const existingSess of sink.listSessions()) {
      const existingCwd = existingSess.worktreePath ?? sink.listProjects().find((pr) => pr.id === existingSess.projectId)?.path;
      if (existingCwd) {
        sessionCwdCache.set(existingSess.id, existingCwd);
      }
    }

    // Subscribe to EventSink for session cwd caching, plugin event bridging, `mod-remote-access` push alerts, and session cleanup
    const unsubRuntimeEvents = sink.subscribe((env) => {
      const ev = env.event;
      if (ev.type === 'fleet.upserted' || ev.type === 'fleet.removed') {
        fleet.syncFromEvent(ev);
      }
      if (ev.type === 'session.created' || ev.type === 'session.updated') {
        const sessCwd = ev.session.worktreePath ?? sink.listProjects().find((pr) => pr.id === ev.session.projectId)?.path;
        if (sessCwd) {
          sessionCwdCache.set(ev.session.id, sessCwd);
        }
      }
      if (pluginHost.hasEventSubscribers(ev.type)) {
        void pluginHost.emitDaemonEvent(ev.type, env).catch(() => {});
      }
      if (ev.type === 'session.deleted') {
        const deletedCwd = sessionCwdCache.get(ev.sessionId) ?? resolveSessionCwd(ev.sessionId);
        sessionCwdCache.delete(ev.sessionId);
        if (live.hooksEngine) {
          void live.hooksEngine.dispatchAsync('post-session', 'session', {
            cwd: deletedCwd,
            sessionId: ev.sessionId,
            summary: `Session ${ev.sessionId} deleted`,
            eventPath: 'post:session:delete',
            signal: daemonShutdownAbort.signal,
          }).catch(() => {});
        }
        void pluginHost.runHooks('post-session', {
          target: 'session',
          cwd: deletedCwd,
          sessionId: ev.sessionId,
          summary: `Session ${ev.sessionId} deleted`,
        }).catch(() => {});
        turnPipeline.clearPeerExposed(ev.sessionId);
        deleteSessionCeiling(sink, ev.sessionId);
        turnPipeline.clearCoreToolSession(ev.sessionId);
        triggerOriginSessions.delete(ev.sessionId);
        releaseTriggerSlotForSession(ev.sessionId);
        delegationDepth.delete(ev.sessionId);
        deleteSessionProvenance(ev.sessionId);
        pausedFleetSessions.delete(ev.sessionId);
        pendingContextEdits.delete(ev.sessionId);
        skillsDeltaTrackers.delete(ev.sessionId);
        skillsTurnOneRendered.delete(ev.sessionId);
        skillsTurnOneIndex.delete(ev.sessionId);
        inMemoryTurnInjectionHistory?.deleteSession(ev.sessionId);
        persistentTurnInjectionHistory?.deleteSession(ev.sessionId);
        if (activeSchedulePowerIds.has(ev.sessionId)) {
          activeSchedulePowerIds.delete(ev.sessionId);
          if (live.powerManager) {
            void live.powerManager.setWorkSignal({
              signal: 'activeSchedules',
              action: 'decrement',
              id: ev.sessionId,
            }).catch(() => {});
          }
        }
        nativeDriver?.compactionSnapshots.deleteSession(ev.sessionId);
        live.activePaymentsHandle?.windows.cancelSessionWindows(ev.sessionId);
        live.activePaymentsHandle?.cardStore.clearSessionSecurityCodes(ev.sessionId);
        live.activePaymentsHandle?.redactor.disarmSession(ev.sessionId);
        sharedCardRedactor.disarmSession(ev.sessionId);
        live.activeBrowserHandle?.closePagesForSession(ev.sessionId);
        if (delegatedChildSessions.has(ev.sessionId)) {
          fleet.finishNode(`sub_${ev.sessionId}`, 'done', { allowOverwritePaused: true });
          releaseDelegatedChild(ev.sessionId);
        }
        fleet.pruneBySessionId(ev.sessionId);
        fleet.syncFromEvent(ev);
        return;
      }
      if (ev.type === 'approval.requested') {
        const safeApprovalSummary = redactLocalText(ev.approval.summary, secretValuesProvider());
        for (const fn of fleet.listNodes(false)) {
          if (fn.sessionId === ev.approval.sessionId) {
            fleet.setAttention(fn.id, { reason: 'approval', detail: safeApprovalSummary });
          }
        }
      } else if (ev.type === 'approval.resolved') {
        const remainingApproval = sink.listApprovals(true).find((a) => a.sessionId === ev.approval.sessionId);
        const safeRemainingSummary = remainingApproval
          ? redactLocalText(remainingApproval.summary, secretValuesProvider())
          : undefined;
        for (const fn of fleet.listNodes(false)) {
          if (fn.sessionId === ev.approval.sessionId) {
            if (remainingApproval) {
              fleet.setAttention(fn.id, { reason: 'approval', detail: safeRemainingSummary });
            } else {
              fleet.clearAttention(fn.id);
            }
          }
        }
      }
      if (
        (ev.type === 'turn.completed' || ev.type === 'turn.failed' || ev.type === 'turn.cancelled')
        && activeSchedulePowerIds.has(ev.sessionId)
      ) {
        activeSchedulePowerIds.delete(ev.sessionId);
        if (live.powerManager) {
          void live.powerManager.setWorkSignal({
            signal: 'activeSchedules',
            action: 'decrement',
            id: ev.sessionId,
          }).catch(() => {});
        }
      }
      if (
        (ev.type === 'turn.completed' || ev.type === 'turn.failed' || ev.type === 'turn.cancelled')
        && activeTriggerSlotSessions.has(ev.sessionId)
      ) {
        releaseTriggerSlotForSession(ev.sessionId);
      }
      if (
        (ev.type === 'turn.completed' || ev.type === 'turn.failed' || ev.type === 'turn.cancelled')
        && delegatedChildSessions.has(ev.sessionId)
        && !pausedFleetSessions.has(ev.sessionId)
        && sink.listQueued(ev.sessionId).length === 0
      ) {
        fleet.finishNode(`sub_${ev.sessionId}`, ev.type === 'turn.failed' ? 'error' : 'done');
        releaseDelegatedChild(ev.sessionId);
      }
      if (live.remoteAccessService) {
        if (ev.type === 'approval.requested') {
          dispatchScopedPush({
            title: `Approval needed: ${ev.approval.toolName}`,
            body: ev.approval.summary,
            data: {
              kind: 'approval',
              approvalId: ev.approval.id,
              sessionId: ev.approval.sessionId,
              toolName: ev.approval.toolName,
              riskClass: ev.approval.riskClass,
            },
            requiredAnyScopes: ['admin'],
          });
        } else if (ev.type === 'turn.completed') {
          dispatchScopedPush({
            title: 'GoodVibes turn completed',
            body: ev.content.slice(0, 140) || 'Completed',
            data: {
              kind: 'completion',
              sessionId: ev.sessionId,
              turnId: ev.turnId,
            },
            requiredAnyScopes: ['admin', 'session:read'],
          });
        }
      }
    });
    unsubRuntimeCleanupRef = unsubRuntimeEvents;

    for (const entry of createDefaultOptInCatalog({
      db: sink.db,
      dataDir,
      exposure,
      requireOsContainment: () => policy.requiresOsContainment(),
      isNonOwnerSession: (sid) => engine.getSessionOverrides(sid)?.turnInputParty?.party === 'other' || turnPipeline.isPeerExposed(sid),
      hasAnyNonOwnerSession: () => turnPipeline.hasPeerExposedSessions() || sink.listSessions().some((s) => engine.getSessionOverrides(s.id)?.turnInputParty?.party === 'other'),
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
      screenUntrustedContent,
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
      onTriggerBusEvent: handleTriggerBusEvent,
      onClusterStateMutated: (method) => {
        applyClusterStateToLocal();
        // NEVER push local neverRun rules on `cluster.group.join` (when `!synced`): doing so would
        // queue a held edit with `[]` that replays post-sync and wipes all owner neverRun rules cluster-wide!
        // Only seed local neverRun rules when creating a brand-new cluster group.
        if (method === 'cluster.group.create') {
          if (policy.listNeverRunPatterns().length > 0) {
            syncClusterNeverRunRules();
          }
          syncClusterDevices();
        } else if (method === 'cluster.group.join') {
          syncClusterDevices();
        }
      },
      getHostCeiling: () => {
        const parsed = PermissionModeSchema.safeParse(sink.getSetting<unknown>('permissions.mode', 'jev-decides'));
        return policy.clampPermissionMode(parsed.success ? parsed.data : 'ask');
      },
      getExtraSecrets: () => secretValuesProvider(),
      sharedCardRedactor,
      onBrowserReady: (ctrl) => { live.activeBrowserHandle = ctrl; },
      onPaymentsReady: (handle) => { live.activePaymentsHandle = handle; },
      onScheduleDue: async (sched, runCtx) => {
        if (live.daemonStopped || sink.isClosed() || runCtx?.signal.aborted || daemonShutdownAbort.signal.aborted) return;
        if (!isSurfaceLeader('schedules')) return;
        const project = resolveTargetProject(sched.projectId, `dispatch schedule "${sched.name}"`);
        const hookAbortSentinel = Symbol('schedule-hook-abort');
        try {
          const hookPromise = runPreSessionHooks({
            projectId: project.id,
            title: `Schedule: ${sched.name}`,
            cwd: project.path,
            source: 'schedule',
          });
          // Suppress unhandled rejection if aborted while hook is still running
          void hookPromise.catch(() => {});
          let onHookAbort: (() => void) | undefined;
          try {
            await Promise.race([
              hookPromise,
              new Promise<never>((_resolve, reject) => {
                onHookAbort = (): void => {
                  reject(hookAbortSentinel);
                };
                if (runCtx?.signal.aborted || daemonShutdownAbort.signal.aborted) {
                  onHookAbort();
                  return;
                }
                runCtx?.signal.addEventListener('abort', onHookAbort, { once: true });
                daemonShutdownAbort.signal.addEventListener('abort', onHookAbort, { once: true });
              }),
            ]);
          } finally {
            if (onHookAbort) {
              runCtx?.signal.removeEventListener('abort', onHookAbort);
              daemonShutdownAbort.signal.removeEventListener('abort', onHookAbort);
            }
          }
        } catch (err) {
          if (
            err === hookAbortSentinel
            || live.daemonStopped
            || sink.isClosed()
            || runCtx?.signal.aborted
            || daemonShutdownAbort.signal.aborted
          ) {
            return;
          }
          throw err;
        }
        if (live.daemonStopped || sink.isClosed() || runCtx?.signal.aborted || daemonShutdownAbort.signal.aborted) return;
        const session = engine.createSession({ projectId: project.id, title: `Schedule: ${sched.name}` });
        markTriggerOrigin(session.id);
        const schedReason = `Schedule: ${sched.name}`;
        const releaseSchedulePowerLock = (): void => {
          if (activeSchedulePowerIds.delete(session.id) && live.powerManager) {
            void live.powerManager.setWorkSignal({
              signal: 'activeSchedules',
              action: 'decrement',
              id: session.id,
            }).catch(() => {});
          }
        };
        activeSchedulePowerIds.set(session.id, schedReason);
        if (live.powerManager) {
          void live.powerManager.setWorkSignal({
            signal: 'activeSchedules',
            action: 'increment',
            id: session.id,
            reason: schedReason,
          }).catch(() => {});
        }
        // Keep the schedule run active until the dispatched turn settles, aborts, or hits the bounded max wait
        // so overlapPolicy ('skip'|'queue') is accurate without permanently holding power locks on stalled turns.
        const SCHEDULE_TURN_MAX_WAIT_MS = 10 * 60_000;
        try {
          await new Promise<void>((resolveRun, rejectRun) => {
            let settled = false;
            const cleanup = (): void => {
              clearTimeout(scheduleWaitTimer);
              unsub();
              runCtx?.signal.removeEventListener('abort', onAbort);
              daemonShutdownAbort.signal.removeEventListener('abort', onAbort);
            };
            const finish = (): void => {
              if (settled) return;
              settled = true;
              cleanup();
              resolveRun();
            };
            const fail = (err: unknown): void => {
              if (settled) return;
              settled = true;
              cleanup();
              rejectRun(err instanceof Error ? err : new Error(String(err)));
            };
            const onAbort = (): void => {
              if (!live.daemonStopped && !sink.isClosed()) {
                try { engine.cancelTurn(session.id); } catch { /* ignore */ }
              }
              finish();
            };
            const scheduleWaitTimer = setTimeout(() => {
              if (!live.daemonStopped && !sink.isClosed()) {
                try { engine.cancelTurn(session.id); } catch { /* ignore */ }
              }
              fail(new Error(`Scheduled turn "${sched.name}" timed out after ${Math.round(SCHEDULE_TURN_MAX_WAIT_MS / 1000)}s`));
            }, SCHEDULE_TURN_MAX_WAIT_MS);
            (scheduleWaitTimer as unknown as { unref?: () => void }).unref?.();
            const unsub = sink.subscribe((env) => {
              if (settled) return;
              if (env.sessionId !== session.id && !(env.event.type === 'session.deleted' && env.event.sessionId === session.id)) return;
              if (env.event.type === 'turn.failed') {
                fail(new Error(env.event.error || 'Scheduled turn failed'));
                return;
              }
              if (
                env.event.type === 'turn.completed'
                || env.event.type === 'turn.cancelled'
                || env.event.type === 'session.deleted'
              ) {
                finish();
              }
            });
            runCtx?.signal.addEventListener('abort', onAbort, { once: true });
            daemonShutdownAbort.signal.addEventListener('abort', onAbort, { once: true });
            if (live.daemonStopped || sink.isClosed() || runCtx?.signal.aborted || daemonShutdownAbort.signal.aborted) {
              onAbort();
              return;
            }
            try {
              engine.sendMessage(session.id, sched.prompt, { explicitOwnerTurn: false });
            } catch (err) {
              fail(err);
            }
          });
        } finally {
          releaseSchedulePowerLock();
        }
      },
      getTimeZone: () => live.ownerProfileStore?.get()?.timezone,
      onWatcherChanges: (changes) => {
        if (live.daemonStopped || sink.isClosed()) return;
        if (!live.triggersEngine || !isSurfaceLeader('watchers')) return;
        const projects = sink.listProjects();
        for (const ch of changes) {
          const watcher = live.watchersRegistry?.get(ch.watcherId);
          const resolvedChangePath = watcher?.workspaceRoot
            ? resolve(watcher.workspaceRoot, ch.path)
            : resolve(ch.path);
          const matchedProject = projects.find((pr) => {
            const root = resolve(pr.path);
            return resolvedChangePath === root || resolvedChangePath.startsWith(`${root}${sep}`);
          });
          let project: ProjectRecord | undefined = matchedProject;
          if (!project) {
            try {
              project = resolveTargetProject(undefined, `dispatch watcher "${ch.label}"`, { cwd: resolvedChangePath });
            } catch {
              project = undefined;
            }
          }
          const payload = JSON.stringify({
            watcherId: ch.watcherId,
            path: ch.path,
            resolvedPath: resolvedChangePath,
            label: ch.label,
            eventKind: ch.eventKind,
            previousHash: ch.previousHash,
            currentHash: ch.currentHash,
          });
          const capturedWatcherTrigEngine = live.triggersEngine;
          void capturedWatcherTrigEngine.evaluateAndExecute('watcher.changed', payload).then(async (outcomes) => {
            if (
              live.daemonStopped
              || sink.isClosed()
              || !project
              || outcomes.length === 0
              || live.triggersEngine !== capturedWatcherTrigEngine
              || capturedWatcherTrigEngine.isDisposed()
            ) {
              return;
            }
            for (const outcome of outcomes) {
              if (outcome.rule.grantId) continue; // Executed via pinned Action Grant
              const sanitizedRawPath = redactLocalText(
                resolvedChangePath.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069\u200e\u200f]+/g, ' ').trim(),
                secretValuesProvider(),
              );
              const screenedPath = await screenUntrustedContent(`watcher-path:${ch.watcherId}`, sanitizedRawPath);
              if (
                live.daemonStopped
                || sink.isClosed()
                || live.triggersEngine !== capturedWatcherTrigEngine
                || capturedWatcherTrigEngine.isDisposed()
              ) {
                return;
              }
              if (screenedPath.held) {
                continue;
              }
              const safeChangePath = screenedPath.text
                .replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069\u200e\u200f]+/g, ' ')
                .trim();
              try {
                await runPreSessionHooks({
                  projectId: project.id,
                  title: `Watcher: ${outcome.rule.name}`,
                  cwd: project.path,
                  source: 'watcher',
                });
              } catch {
                continue;
              }
              if (
                live.daemonStopped
                || sink.isClosed()
                || live.triggersEngine !== capturedWatcherTrigEngine
                || capturedWatcherTrigEngine.isDisposed()
              ) {
                return;
              }
              const s = engine.createSession({ projectId: project.id, title: `Watcher: ${outcome.rule.name}` });
              if (!tryAcquireTriggerSlotForSession(s.id)) {
                capturedWatcherTrigEngine.markFiringStormCapped(outcome.firingId);
                try { engine.deleteSession(s.id); } catch { /* ignore */ }
                continue;
              }
              markTriggerOrigin(s.id);
              exposure.record(s.id, 'watcher', ch.watcherId);
              policy.taintLedger.recordRead(s.id, 'watcher', ch.watcherId, safeChangePath);
              try {
                engine.sendMessage(s.id, outcome.rule.actionPrompt.replace(/\{\{path\}\}/g, () => safeChangePath), { explicitOwnerTurn: false });
              } catch {
                releaseTriggerSlotForSession(s.id);
              }
            }
          }).catch(() => {});
        }
      },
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
          turnPipeline.clearPeerExposed(trimmed);
          delegatedChildSessions.delete(trimmed);
          delegationDepth.delete(trimmed);
          triggerOriginSessions.delete(trimmed);
          deleteSessionProvenance(trimmed);
          pendingContextEdits.delete(trimmed);
        });
      },
      contractWorktreeProvisioner,
      resolveProjectPath: (projectId) => sink.listProjects().find((p) => p.id === projectId)?.path,
      defaultTriggerCwd: resolvePrimaryWorkspaceRoot,
      hasDecisionId: (id) => Boolean(decisionLog.get(id)),
      onContractsReady: (eng) => { live.contractsEngine = eng; },
      workflowStepRunner: turnPipeline.runWorkflowStepInDaemon,
      workflowToolRunner: turnPipeline.runWorkflowToolInDaemon,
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
        const projects = sink.listProjects();
        return projects.length === 1 ? projects[0]!.path : undefined;
      },
      getProjectRoots: () => [...new Set(sink.listProjects().map((p) => resolve(p.path)))].sort((a, b) => a.localeCompare(b)),
      onSkillsReady: (reg) => {
        live.skillsRegistry = reg;
        if (!reg) {
          skillsDeltaTrackers.clear();
          skillsTurnOneRendered.clear();
          skillsTurnOneIndex.clear();
        } else {
          pluginHost.syncActivatedSkillBundles();
        }
      },
      onCloudflareReady: (svc) => {
        live.cloudflareService = svc;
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
        if (h && !persistentTurnInjectionHistory) {
          persistentTurnInjectionHistory = new TurnInjectionHistory(sink.db);
        }
      },
      onKnowledgeReady: (st) => {
        live.knowledgeStore = st;
        if (st && !persistentTurnInjectionHistory) {
          persistentTurnInjectionHistory = new TurnInjectionHistory(sink.db);
        }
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
          applyClusterStateToLocal();
          syncClusterDevices();
          if (serverCleanupRef) {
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
      onClusterReady: (svc) => {
        try { unsubClusterTransportBridge?.(); } catch { /* ignore */ }
        unsubClusterTransportBridge = null;
        live.clusterService = svc;
        if (svc) {
          attachClusterTransportBridge(svc);
          applyClusterStateToLocal();
          // NEVER push local neverRun rules on boot (`onClusterReady`): node may not be synced yet,
          // and pushing stale/empty local rules would overwrite cluster owner rules after sync completes.
          syncClusterDevices();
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
        syncClusterDevices();
      },
      onDeviceRevoked: (deviceId, authKind) => {
        auth.revokeBrowserSessions(deviceId, authKind);
        auth.disconnectWsDevice(deviceId, authKind);
        auth.disconnectSseDevice(deviceId, authKind);
        if (authKind !== 'peer') {
          auth.severRevokedRelayPipes('device-revoked');
          syncClusterDevices(deviceId);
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
        return {
          kind: 'device',
          deviceId: p.deviceId,
          scopes: p.scopes,
          authSource,
          ...(p.credentialExpiresAt !== undefined ? { credentialExpiresAt: p.credentialExpiresAt } : {}),
        };
      },
      onTriggersReady: (eng) => {
        activeTriggerSlotSessions.clear();
        activeTriggerSlotReleases.clear();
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
      onCiFailure: handleCiFailure,
      onPromptTrigger: async (outcome, dispatchCtx) => {
        if (live.daemonStopped || sink.isClosed() || dispatchCtx.isDisposed()) return;
        let project: ProjectRecord | undefined;
        try {
          project = resolveTargetProject(undefined, `dispatch prompt trigger "${outcome.rule.name}"`);
        } catch {
          return;
        }
        try {
          await runPreSessionHooks({
            projectId: project.id,
            title: `Trigger: ${outcome.rule.name}`,
            cwd: project.path,
            source: 'prompt-trigger',
          });
        } catch {
          return;
        }
        if (live.daemonStopped || sink.isClosed() || dispatchCtx.isDisposed()) return;
        // `mod-triggers` ALREADY holds one acquired run slot (`dispatchCtx.slotAcquired === true`);
        // transfer ownership to the session lifecycle rather than acquiring a second slot!
        if (!dispatchCtx.transferSlotOwnership()) return;
        let sess: SessionRecord;
        try {
          sess = engine.createSession({ projectId: project.id, title: `Trigger: ${outcome.rule.name}` });
        } catch {
          dispatchCtx.releaseSlot();
          return;
        }
        registerTransferredTriggerSlot(sess.id, dispatchCtx.releaseSlot);
        markTriggerOrigin(sess.id);
        try {
          engine.sendMessage(sess.id, outcome.rule.actionPrompt, { explicitOwnerTurn: false });
        } catch {
          releaseTriggerSlotForSession(sess.id);
        }
      },
      onConsolidationReceipt: (receipt, formatted) => {
        if (live.daemonStopped || sink.isClosed()) return;
        dispatchScopedPush({
          title: 'Memory consolidation completed',
          body: (formatted || `Merged ${receipt.merged}, archived ${receipt.archived}, proposed ${receipt.proposalsCreated}`).slice(0, 180),
          requiredAnyScopes: ['admin'],
        });
      },
      onEmailTriageNotice: (notice) => {
        if (live.daemonStopped || sink.isClosed()) return;
        if (!isSurfaceLeader('email')) return;
        dispatchScopedPush({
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
        dispatchScopedPush({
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
      isHomeAssistantDevicePaired: (deviceId) => {
        const principal = requestPrincipalStorage.getStore();
        if (!principal || !live.remoteAccessService) return false;
        if (!live.remoteAccessService.isDeviceActive(deviceId)) return false;
        if (principal.kind === 'owner') return true;
        return principal.kind === 'device' && principal.deviceId === deviceId;
      },
      onHomeAssistantTurn: async (req) => {
        if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) {
          throw new Error('Daemon shutting down');
        }
        const project = resolveTargetProject(undefined, 'handle Home Assistant turn');
        const screened = await screenUntrustedContent(`homeassistant:${req.deviceId ?? 'assist'}`, req.text);
        if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) {
          throw new Error('Daemon shutting down');
        }
        let safeConvId = 'assist';
        if (req.conversationId && req.conversationId.trim()) {
          const screenedConvId = await screenUntrustedContent(
            `homeassistant-conv:${req.deviceId ?? 'assist'}`,
            req.conversationId.slice(0, 256),
          );
          if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) {
            throw new Error('Daemon shutting down');
          }
          if (!screenedConvId.held) {
            const cleanedConvId = redactLocalText(
              screenedConvId.text.replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ').trim(),
              secretValuesProvider(),
            ).slice(0, 64);
            if (cleanedConvId) safeConvId = cleanedConvId;
          }
        }
        const haTitle = `Home Assistant: ${safeConvId}`;
        await runPreSessionHooks({
          projectId: project.id,
          title: haTitle,
          cwd: project.path,
          source: 'homeassistant',
        });
        if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) {
          throw new Error('Daemon shutting down');
        }
        const sess = engine.createSession({ projectId: project.id, title: haTitle });
        markTriggerOrigin(sess.id);
        turnPipeline.narrowSessionCeiling(sess.id, undefined, {
          permissionMode: 'plan',
          turnInputParty: { party: 'other', who: `homeassistant:${req.deviceId ?? 'assist'}` },
        });
        exposure.record(sess.id, 'channel', 'homeassistant');
        policy.taintLedger.recordRead(sess.id, 'channel', 'homeassistant', screened.text);
        if (screened.held) {
          const holdReason = screened.holdReason ?? 'protected-input';
          sink.commit([{
            sessionId: sess.id,
            event: {
              type: 'message.upserted',
              message: {
                id: `ha_hold_${randomUUID()}`,
                sessionId: sess.id,
                role: 'system',
                content: `[Home Assistant input quarantined by security screening: ${holdReason}]`,
                deliveryState: 'sent',
                createdAt: Date.now(),
                updatedAt: Date.now(),
              },
            },
          }]);
          return `Request quarantined by security screening (${holdReason}) and was not sent to the model.`;
        }
        const cachedHa = activeDriverSessions.get(sess.id);
        if (cachedHa) {
          activeDriverSessions.delete(sess.id);
          await cachedHa.session.stop().catch(() => {});
        }
        if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) {
          throw new Error('Daemon shutting down');
        }
        return new Promise<string>((resolveReply, rejectReply) => {
          let settled = false;
          const cleanup = (): void => {
            clearTimeout(timer);
            unsub();
            daemonShutdownAbort.signal.removeEventListener('abort', onShutdown);
          };
          const safeCancelTurn = (): void => {
            if (!live.daemonStopped && !sink.isClosed()) {
              try { engine.cancelTurn(sess.id); } catch { /* ignore if sink closed */ }
            }
          };
          const onShutdown = (): void => {
            if (settled) return;
            settled = true;
            cleanup();
            safeCancelTurn();
            rejectReply(new Error('Daemon shutting down'));
          };
          const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            cleanup();
            safeCancelTurn();
            rejectReply(new Error('Home Assistant turn timed out'));
          }, 60_000);
          (timer as unknown as { unref?: () => void }).unref?.();
          daemonShutdownAbort.signal.addEventListener('abort', onShutdown, { once: true });
          const unsub = sink.subscribe((envelope) => {
            if (settled) return;
            if (envelope.sessionId !== sess.id && !(envelope.event.type === 'session.deleted' && envelope.event.sessionId === sess.id)) return;
            if (envelope.event.type === 'turn.completed') {
              settled = true;
              cleanup();
              resolveReply(envelope.event.content);
            } else if (envelope.event.type === 'turn.failed') {
              settled = true;
              cleanup();
              rejectReply(new Error(envelope.event.error));
            } else if (envelope.event.type === 'turn.cancelled') {
              settled = true;
              cleanup();
              rejectReply(new Error('Home Assistant turn cancelled'));
            } else if (envelope.event.type === 'session.deleted') {
              settled = true;
              cleanup();
              rejectReply(new Error('Home Assistant turn session deleted'));
            }
          });
          if (daemonShutdownAbort.signal.aborted || live.daemonStopped) {
            onShutdown();
            return;
          }
          try {
            engine.sendMessage(sess.id, screened.text, { explicitOwnerTurn: false });
          } catch (err) {
            if (!settled) {
              settled = true;
              cleanup();
              rejectReply(err);
            }
          }
        });
      },
      onVolumeAlert: (alert) => {
        if (live.daemonStopped || sink.isClosed()) return;
        if (alert.kind === 'budget-exceeded') {
          const detail = alert.breaches
            .map((b) => `${b.budget} (${b.kind}) ${b.actual}/${b.maximum}`)
            .join('; ');
          dispatchScopedPush({
            title: `Judgment volume budget exceeded (${alert.breaches.length})`,
            body: (detail || 'Judgment volume budget exceeded').slice(0, 180),
            requiredAnyScopes: ['admin'],
          });
        } else if (alert.kind === 'incomplete-window') {
          dispatchScopedPush({
            title: 'Judgment volume window truncated',
            body: `Decision log query hit limit (${alert.limit}); volume counts may be incomplete.`,
            requiredAnyScopes: ['admin'],
          });
        } else if (alert.kind === 'unavailable') {
          dispatchScopedPush({
            title: 'Judgment volume monitor unavailable',
            body: alert.reason.slice(0, 180),
            requiredAnyScopes: ['admin'],
          });
        } else {
          dispatchScopedPush({
            title: 'Judgment volume monitor recovered',
            body: 'Judgment call volume returned within configured budgets.',
            requiredAnyScopes: ['admin'],
          });
        }
      },
      onChannelInbound: (msg) => handleChannelInbound(msg, { allowAdminImplicitBind: true }),
      isNeverRun: (cmd, wsRoot) => policy.checkNeverRun(cmd, wsRoot),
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

    // Core kernel RPC module composed from cohesive domain submodules
    const coreModule = defineModule({
      manifest: {
        id: 'core',
        name: 'GoodVibes Kernel Core',
        version: '4.0.0',
        kind: 'core',
        description: 'Projects, sessions, turns, queues, approvals, drivers, settings, and module control',
        capabilities: ['sessions', 'turns', 'queues', 'approvals', 'drivers', 'modules'],
      },
      setup(ctx) {
        registerSessionRpcs(ctx, daemonCtx);
        registerProviderRpcs(ctx, daemonCtx);
        registerSystemRpcs(ctx, daemonCtx);
      },
    });

    await registry.register(coreModule);
    await registry.register(createSecretsModule(secrets, {
      onChange: () => {
        const syncEval = buildJevEvaluator();
        policy.setJevEvaluator(syncEval);
        const rawTaintPort = live.currentJudgmentPort ? stripCalibratedBands(live.currentJudgmentPort) : undefined;
        policy.setTaintPort(rawTaintPort, { endpoint: latestCalibrationEndpoint });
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
                if (reg.method !== 'git.checkpoint.restore') {
                  ctx.registerRpc(reg);
                  return;
                }
                ctx.registerRpc({
                  ...reg,
                  riskClass: 'admin',
                  handler: async (input) => {
                    const caller = requestPrincipalStorage.getStore();
                    if (caller?.kind === 'device' && !caller.scopes.includes('admin')) {
                      throw new Error(`Forbidden: device "${caller.deviceId}" requires admin scope for git.checkpoint.restore`);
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
                      if (!rawCwd || !expectedCwd || canonicalizeWorktreePath(rawCwd) !== canonicalizeWorktreePath(expectedCwd)) {
                        throw new Error(`Forbidden: git.checkpoint.restore cwd must match session "${sessionId}" workspace`);
                      }
                      const trackedCp = sink.listCheckpoints(sessionId).find(
                        (c) => c.id === checkpointId && c.sessionId === sessionId && c.commitSha.toLowerCase() === commitSha,
                      );
                      if (!trackedCp) {
                        throw new Error(`Checkpoint "${checkpointId}" is not a verified checkpoint for session "${sessionId}"`);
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
                      const forwardedInput = !forceFsOnly && rec
                        ? { ...rec, rollbackTurns: effectiveRollbackTurns }
                        : input;
                      const innerHandler = reg.handler as (args: unknown) => Promise<RollbackSyncResult>;
                      const res = await innerHandler(forwardedInput);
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
                      pendingContextEdits.delete(sessionId);
                      nativeDriver?.clearContextEdits(sessionId);
                      const ds = activeDriverSessions.get(sessionId);
                      (ds?.session as NativeDriverSession | undefined)?.clearContextEdits?.();
                      if (!forceFsOnly && res?.driverRolledBack && rewindAnchorMessageId !== undefined) {
                        sink.rewindSessionMessages(sessionId, rewindAnchorMessageId, secretValuesProvider());
                      }
                      return res;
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
      resolveReadFilter: () =>
        buildFleetReadFilterForPrincipal(
          requestPrincipalStorage.getStore(),
          buildDefaultExportRedactionContext({
            secretValues: secretValuesProvider(),
            profileValues: live.ownerProfileStore?.exportMaskValues() ?? [],
          }),
        ),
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

    // Auto-load previously enabled opt-in modules (wrapped with workspace containment for non-admin devices,
    // skipping any module prohibited by active OS-native ManagedPolicy; per-module fault boundary prevents a
    // single broken module from aborting daemon boot or blocking sibling modules)
    for (const modId of getEnabledModules()) {
      if (modId === 'mod-browser' && managedPolicy?.limits?.allowLocalBrowser === false) continue;
      if (REMOTE_ACCESS_OPT_IN_MODULES.has(modId) && managedPolicy?.limits?.allowRemoteAccess === false) continue;
      if (!allowThirdPartyPlugins && thirdPartyOptInIds.has(modId)) continue;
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

    // Load installed sandboxed third-party plugins (fail-safe: per-plugin quarantine/errors never crash daemon)
    await pluginHost.loadAll();

    // Reconnect persisted MCP servers cleanly on startup (reading encrypted headers/env from EncryptedSecretsStore)
    await mcpManager.restoreSavedMcpServers();

    const hub = new KernelWsHub(sink, registry);
    live.hub = hub;
    hubCleanupRef = hub;

    const browserSessionSweepIntervalMs = options.browserSessionSweepIntervalMs ?? 60_000;
    const browserSessionSweepTimer = setInterval(auth.sweepExpiredBrowserSessions, browserSessionSweepIntervalMs);
    (browserSessionSweepTimer as unknown as { unref?: () => void }).unref?.();
    browserSessionSweepCleanupRef = browserSessionSweepTimer;

    const httpRouter = createDaemonHttpRouter(daemonCtx);
    universalHttpMcpCleanupRef = httpRouter.universalHttpMcp;

    localHttpDispatchRef = async (req: Request): Promise<Response> => {
      const out = await httpRouter.handleHttpRequest(req, {
        boundPort: getBoundPort(),
        remoteAddress: '127.0.0.1',
      });
      return out ?? new Response('Bad Request', { status: 400 });
    };

    const server = httpRouter.createBunServer();
    serverCleanupRef = server;
    preview.setDaemonServedPort(server.port ?? requestedPort);

    if (
      managedPolicy?.limits?.allowRemoteAccess !== false
      && live.remoteAccessService
      && sink.getSetting<boolean>('remote.relayEnabled', false) === true
    ) {
      await reconcileRelayReachability();
    }

    if (dbPath !== ':memory:') {
      if (nativeDriver && process.env['GOODVIBES_TEST_ISOLATED'] !== '1') {
        void nativeDriver.modelCatalog.refresh({ force: false }).catch(() => {});
      }
      // Best-effort orphan managed worktree GC across registered git projects
      // (protecting both non-closed sessions AND unmerged Work Contract attempt worktrees!)
      const activeWorktrees = new Set<string>(getProtectedContractWorktreePaths());
      for (const s of sink.listSessions()) {
        if (s.status !== 'closed' && s.worktreePath) {
          activeWorktrees.add(resolve(s.worktreePath));
          activeWorktrees.add(canonicalizeWorktreePath(s.worktreePath));
        }
      }
      for (const proj of sink.listProjects()) {
        if (existsSync(join(proj.path, '.git'))) {
          void pruneOrphanManagedWorktrees(proj.path, activeWorktrees, {
            deleteBranches: true,
            requireOsContainment: requireGitOsContainment,
          }).catch(() => {});
        }
      }
    }
    autoUpdater.start();

    // Drain any recovered replay_safe outbox rows AND persisted queued prompts for idle sessions on startup
    void engine.drainOutbox();
    for (const s of sink.listSessions()) {
      if (s.status === 'idle' && !pausedFleetSessions.has(s.id) && sink.listQueued(s.id).length > 0) {
        engine.drainSessionQueue(s.id);
      }
    }

    const actualPort = server.port ?? requestedPort;
    const connectableHost = host === '0.0.0.0'
      ? '127.0.0.1'
      : host === '::' || host === '[::]'
        ? '[::1]'
        : host.includes(':') && !host.startsWith('[')
          ? `[${host}]`
          : host;
    const httpUrl = `http://${connectableHost}:${actualPort}`;
    const wsUrl = `ws://${connectableHost}:${actualPort}/ws`;
    const discoveryPath = join(dataDir, 'daemon.json');

    if (options.writeDiscoveryFile !== false) {
      writeFileAtomic(
        discoveryPath,
        JSON.stringify({ pid: process.pid, host, port: actualPort, url: httpUrl, wsUrl, token, startedAt: Date.now() }, null, 2),
        { mode: 0o600, ensurePrivateParent: true },
      );
    }

    // Mark boot healthy ONLY at the very end of startup after updater, queue drain, and discovery file succeed.
    if (dbPath !== ':memory:') {
      bootRollback.markBootHealthy();
    }

    let stopPromise: Promise<void> | null = null;
    const stopDaemon = (): Promise<void> => {
      if (stopPromise) return stopPromise;
      live.daemonStopped = true;
      daemonShutdownAbort.abort();
      stopPromise = (async () => {
        const STOP_PHASE_DEADLINE_MS = 6_000;
        const runBoundedPhase = async (tasks: readonly Promise<unknown>[], deadlineMs = STOP_PHASE_DEADLINE_MS): Promise<void> => {
          if (tasks.length === 0) return;
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([
              Promise.allSettled(tasks),
              new Promise<void>((resolveDeadline) => {
                timer = setTimeout(resolveDeadline, deadlineMs);
                (timer as unknown as { unref?: () => void }).unref?.();
              }),
            ]);
          } finally {
            if (timer !== undefined) clearTimeout(timer);
          }
        };
        try {
          live.relayReachabilityController?.dispose();
          setRelayReachabilityController(null);
        } catch { /* ignore */ }
        try { settingSubscribers.clear(); } catch { /* ignore */ }
        try {
          calibrationWatcherCleanupRef?.close();
          calibrationWatcherCleanupRef = null;
        } catch { /* ignore */ }
        try {
          clearInterval(browserSessionSweepTimer);
          browserSessionSweepCleanupRef = null;
        } catch { /* ignore */ }
        try { auth.browserSessions.clear(); } catch { /* ignore */ }
        try { auth.wsTickets.clear(); } catch { /* ignore */ }
        for (const closers of [...auth.activeCookieWsClosers.values()]) {
          for (const closeFn of [...closers]) {
            try { closeFn(); } catch { /* ignore */ }
          }
        }
        try { auth.activeCookieWsClosers.clear(); } catch { /* ignore */ }
        for (const entry of [...auth.activeDeviceWsEntries]) {
          try { entry.close(); } catch { /* ignore */ }
        }
        try { auth.activeDeviceWsEntries.clear(); } catch { /* ignore */ }
        for (const entry of [...auth.activeRelayCodeWsEntries]) {
          try { entry.close(); } catch { /* ignore */ }
        }
        try { auth.activeRelayCodeWsEntries.clear(); } catch { /* ignore */ }
        try { auth.activeLiveWsClients.clear(); } catch { /* ignore */ }
        try { autoUpdater.stop(); } catch { /* ignore */ }
        try { unsubRuntimeEvents(); } catch { /* ignore */ }
        for (const sse of [...auth.activeSseClients]) {
          try { sse.close(); } catch { /* ignore */ }
        }
        auth.activeSseClients.clear();
        for (const outbox of [...auth.activeWsOutboxes]) {
          try { outbox.close(); } catch { /* ignore */ }
        }
        auth.activeWsOutboxes.clear();
        for (const tunnel of [...activePreviewTunnels]) {
          try { tunnel.close(1001, 'Daemon shutting down'); } catch { /* ignore */ }
        }
        activePreviewTunnels.clear();
        // Stop listening for new HTTP/WS connections and detach live WS hub clients immediately before async teardown
        try { server.stop(false); } catch { /* ignore */ }
        try { hub.dispose(); } catch { /* ignore */ }
        const shutdownAt = clockNow();
        for (const pending of [...pendingPhoneCommands.values()]) {
          clearTimeout(pending.timer);
          try {
            pending.resolve({
              commandId: pending.commandId,
              deviceId: pending.deviceId,
              command: pending.command,
              ok: false,
              error: 'Daemon shutting down before device result was received',
              completedAt: shutdownAt,
            });
          } catch { /* ignore */ }
        }
        pendingPhoneCommands.clear();
        try { pluginHost.dispose(); } catch { /* ignore */ }
        try { engine.dispose(); } catch { /* ignore */ }
        const activeDriverEntries = [...activeDriverSessions.values()];
        activeDriverSessions.clear();
        await runBoundedPhase(
          activeDriverEntries.map((ds) =>
            Promise.resolve()
              .then(() => ds.session.stop())
              .catch(() => {}),
          ),
        );
        for (const fid of [...activeSubscriptionFlows.keys()]) {
          try { cleanupSubscriptionFlow(fid); } catch { /* ignore */ }
        }
        activeSubscriptionFlows.clear();
        for (const fid of [...drainingSubscriptionServers.keys()]) {
          try { stopDrainingSubscriptionServers(fid); } catch { /* ignore */ }
        }
        try { nativeDriver?.dispose(); } catch { /* ignore */ }
        try { claudeDriver?.dispose(); } catch { /* ignore */ }
        for (const d of drivers.list()) {
          if (d === nativeDriver || d === claudeDriver) continue;
          try { d.dispose?.(); } catch { /* ignore */ }
        }
        const mcpClientEntries = [...mcpClients.values()];
        mcpClients.clear();
        await runBoundedPhase(
          mcpClientEntries.map((entry) =>
            Promise.resolve()
              .then(() => entry.client.stop())
              .catch(() => {}),
          ),
        );
        for (const sched of [...codeIndexSchedulers.values()]) {
          try { sched.dispose(); } catch { /* ignore */ }
        }
        codeIndexSchedulers.clear();
        for (const codeIdx of [...codeIndexStores.values()]) {
          try { codeIdx.close(); } catch { /* ignore */ }
        }
        codeIndexStores.clear();
        try { httpRouter.universalHttpMcp.close(); } catch { /* ignore */ }
        try { turnPipeline.clearAllCoreToolState(); } catch { /* ignore */ }
        try { stopAllBackgroundProcesses(); } catch { /* ignore */ }
        try { await registry.disposeAll(); } catch { /* ignore */ }
        try { server.stop(true); } catch { /* ignore */ }
        try { decisionLog[Symbol.dispose](); } catch { /* ignore */ }
        decisionLogCleanupRef = null;
        try { sink.close(); } catch { /* ignore */ }
        try { secrets.dispose(); } catch { /* ignore */ }
        secretsCleanupRef = null;
        // Unlink discovery file BEFORE releasing `homeLock` so a replacement daemon cannot race and lose its new `daemon.json`
        if (options.writeDiscoveryFile !== false && existsSync(discoveryPath)) {
          try {
            const parsed = JSON.parse(readFileSync(discoveryPath, 'utf8')) as { pid?: number };
            if (parsed.pid === process.pid) {
              rmSync(discoveryPath, { force: true });
            }
          } catch { /* ignore */ }
        }
        try { homeLock?.release(); } catch { /* ignore */ }
      })();
      return stopPromise;
    };
    stopDaemonRef = stopDaemon;

    return {
      port: actualPort,
      host,
      url: httpUrl,
      wsUrl,
      token,
      dataDir,
      secrets,
      managedPolicy,
      allowThirdPartyPlugins,
      sink,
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
      getRelayReachability: () => live.relayReachabilityController,
      dispatchHttp: (req) => localHttpDispatchRef!(req),
      stop: stopDaemon,
    };
  } catch (startupErr) {
    live.daemonStopped = true;
    try { serverCleanupRef?.stop(true); serverCleanupRef = null; } catch { /* ignore */ }
    try { daemonShutdownAbort.abort(); } catch { /* ignore */ }
    try {
      relayReachabilityCleanupRef.current?.dispose();
      relayReachabilityCleanupRef.current = null;
    } catch { /* ignore */ }
    try { settingSubscribersCleanupRef?.clear(); } catch { /* ignore */ }
    try {
      calibrationWatcherCleanupRef?.close();
      calibrationWatcherCleanupRef = null;
    } catch { /* ignore */ }
    try {
      if (browserSessionSweepCleanupRef) {
        clearInterval(browserSessionSweepCleanupRef);
        browserSessionSweepCleanupRef = null;
      }
    } catch { /* ignore */ }
    try { autoUpdaterCleanupRef?.stop(); } catch { /* ignore */ }
    try { unsubRuntimeCleanupRef?.(); } catch { /* ignore */ }
    if (authCleanupRef) {
      for (const sse of [...authCleanupRef.activeSseClients]) {
        try { sse.close(); } catch { /* ignore */ }
      }
      authCleanupRef.activeSseClients.clear();
      for (const outbox of [...authCleanupRef.activeWsOutboxes]) {
        try { outbox.close(); } catch { /* ignore */ }
      }
      authCleanupRef.activeWsOutboxes.clear();
      try { authCleanupRef.browserSessions.clear(); } catch { /* ignore */ }
      try { authCleanupRef.wsTickets.clear(); } catch { /* ignore */ }
      try { authCleanupRef.activeCookieWsClosers.clear(); } catch { /* ignore */ }
      try { authCleanupRef.activeDeviceWsEntries.clear(); } catch { /* ignore */ }
      try { authCleanupRef.activeLiveWsClients.clear(); } catch { /* ignore */ }
      try { authCleanupRef.activeRelayCodeWsEntries.clear(); } catch { /* ignore */ }
    }
    if (activePreviewTunnelsCleanupRef) {
      for (const tunnel of [...activePreviewTunnelsCleanupRef]) {
        try { tunnel.close(1001, 'Daemon startup failed'); } catch { /* ignore */ }
      }
      activePreviewTunnelsCleanupRef.clear();
    }
    if (pendingPhoneCommandsCleanupRef) {
      const abortAt = clockNow();
      for (const pending of [...pendingPhoneCommandsCleanupRef.values()]) {
        clearTimeout(pending.timer);
        try {
          pending.resolve({
            commandId: pending.commandId,
            deviceId: pending.deviceId,
            command: pending.command,
            ok: false,
            error: 'Daemon startup failed before device result was received',
            completedAt: abortAt,
          });
        } catch { /* ignore */ }
      }
      pendingPhoneCommandsCleanupRef.clear();
    }
    try { pluginHostCleanupRef?.dispose(); } catch { /* ignore */ }
    try { engineRef?.dispose(); } catch { /* ignore */ }
    if (activeDriverSessionsCleanupRef) {
      for (const ds of [...activeDriverSessionsCleanupRef.values()]) {
        try { await ds.session.stop(); } catch { /* ignore */ }
      }
      activeDriverSessionsCleanupRef.clear();
    }
    for (const fid of [...activeSubscriptionFlows.keys()]) {
      try { cleanupSubscriptionFlow(fid); } catch { /* ignore */ }
    }
    activeSubscriptionFlows.clear();
    for (const fid of [...drainingSubscriptionServers.keys()]) {
      try { stopDrainingSubscriptionServers(fid); } catch { /* ignore */ }
    }
    try { nativeDriverCleanupRef?.dispose(); } catch { /* ignore */ }
    try { claudeDriverCleanupRef?.dispose(); } catch { /* ignore */ }
    if (driversCleanupRef) {
      for (const d of driversCleanupRef.list()) {
        if (d === nativeDriverCleanupRef || d === claudeDriverCleanupRef) continue;
        try { d.dispose?.(); } catch { /* ignore */ }
      }
    }
    if (mcpClientsCleanupRef) {
      for (const entry of [...mcpClientsCleanupRef.values()]) {
        try { await entry.client.stop(); } catch { /* ignore */ }
      }
      mcpClientsCleanupRef.clear();
    }
    if (codeIndexSchedulersCleanupRef) {
      for (const sched of [...codeIndexSchedulersCleanupRef.values()]) {
        try { sched.dispose(); } catch { /* ignore */ }
      }
      codeIndexSchedulersCleanupRef.clear();
    }
    if (codeIndexStoresCleanupRef) {
      for (const codeIdx of [...codeIndexStoresCleanupRef.values()]) {
        try { codeIdx.close(); } catch { /* ignore */ }
      }
      codeIndexStoresCleanupRef.clear();
    }
    try { universalHttpMcpCleanupRef?.close(); } catch { /* ignore */ }
    try { stopAllBackgroundProcesses(); } catch { /* ignore */ }
    try { hubCleanupRef?.dispose(); } catch { /* ignore */ }
    try { await registryCleanupRef?.disposeAll(); } catch { /* ignore */ }
    try { serverCleanupRef?.stop(true); } catch { /* ignore */ }
    try { decisionLogCleanupRef?.[Symbol.dispose](); } catch { /* ignore */ }
    try { sinkCleanupRef?.close(); } catch { /* ignore */ }
    try { secretsCleanupRef?.dispose(); } catch { /* ignore */ }
    secretsCleanupRef = null;
    try { homeLock?.release(); } catch { /* ignore */ }
    throw startupErr;
  }
}
