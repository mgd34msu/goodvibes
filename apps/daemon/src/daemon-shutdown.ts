import { existsSync, readFileSync, rmSync, type FSWatcher } from 'node:fs';
import type { ClaudeCodeAgentDriver } from '@goodvibes/driver-claude-code';
import { remainsEnded, type DriverRegistry } from '@goodvibes/driver-core';
import type { NativeAgentDriver } from '@goodvibes/driver-native';
import type { SqliteDecisionLog } from '@goodvibes/judgment';
import type { EventSink, HeldHomeLock, KernelWsHub, ModuleRegistry, SessionEngine } from '@goodvibes/kernel';
import type { RelayReachabilityController } from '@goodvibes/mod-remote-access';
import { letCommandsFinish, type WrittenFolders } from '@goodvibes/sandbox';
import type { EncryptedSecretsStore } from '@goodvibes/secrets';
import {
  stopAllBackgroundProcesses,
  type CodeIndexReindexScheduler,
  type CodeIndexStore,
  type createUniversalHttpMcpHandler,
} from '@goodvibes/tools-core';
import type { DaemonAuthManager, WsData } from './auth-principals.ts';
import type { DaemonAutoUpdater } from './auto-updater.ts';
import type { ChannelReplies } from './channel-replies.ts';
import type { SubscriptionFlowTracker } from './daemon-boot.ts';
import type {
  ActiveDriverSessionEntry,
  DaemonLiveServices,
  DaemonOptions,
  McpClientEntry,
} from './daemon-context.ts';
import type { DeviceRequests } from './device-requests.ts';
import type { IdleDriverSessions } from './idle-driver-sessions.ts';
import type { DaemonPluginHost } from './plugin-loader.ts';
import type { DaemonExecutionRuntime } from './execution-runtime.ts';
import type { PreviewGates } from './preview-gates.ts';
import type { PreviewPipes } from './preview-pipes.ts';
import type { PreviewTunnelSession } from './preview-tunnel.ts';
import type { ProjectPlaces } from './moved-project-folders.ts';
import { endRestOfService, onceEach } from './service-entry.ts';
import type { StartNotice } from './startup-status.ts';
import type { DaemonTurnPipeline } from './turn-pipeline.ts';
import type { DraftsOfDeletedChats } from './draft-cleanup.ts';

/** The modules end the programs and connections they have; each of those has a time of its own to go. */
const MODULES_END_WITHIN_MS = 60_000;
/** Whoever waits for less than this needs no explanation. */
const SAY_AFTER_MS = 1_000;

const CLOSE_EVERY_MS = 100;

/** Before GoodVibes ends, another machine takes over its chats. */
export interface ChatsHandover {
  /** The machines that may take them, by name. */
  readonly to: string;
  /** Settles once one of them answers the chats, or none can. */
  readonly done: Promise<void>;
}

export interface DaemonCleanupRefs {
  homeLock: HeldHomeLock | null;
  writtenFolders: WrittenFolders | null;
  sink: EventSink | null;
  draftsOfDeletedChats: DraftsOfDeletedChats | null;
  projectPlaces: ProjectPlaces | null;
  secrets: EncryptedSecretsStore | null;
  decisionLog: SqliteDecisionLog | null;
  engine: SessionEngine | null;
  hub: KernelWsHub | null;
  registry: ModuleRegistry | null;
  relayReachability: RelayReachabilityController | null;
  settingSubscribers: Map<string, Set<(newValue: unknown) => void>> | null;
  unsubRuntime: (() => void) | null;
  autoUpdater: DaemonAutoUpdater | null;
  browserSessionSweepTimer: ReturnType<typeof setInterval> | null;
  idleMaintenanceTimer: ReturnType<typeof setInterval> | null;
  calibrationWatcher: FSWatcher | null;
  /** One for each address (see `needsLocalAddress`). */
  servers: ReturnType<typeof Bun.serve<WsData>>[];
  /** Answers at the addresses until `servers` do. */
  startNotice: StartNotice | null;
  mcpClients: Map<string, McpClientEntry> | null;
  disposeMcpReconnectTimers: (() => Promise<void>) | null;
  universalHttpMcp: ReturnType<typeof createUniversalHttpMcpHandler> | null;
  drivers: DriverRegistry | null;
  auth: DaemonAuthManager | null;
  activeDriverSessions: Map<string, ActiveDriverSessionEntry> | null;
  activePreviewTunnels: Set<PreviewTunnelSession> | null;
  previewGates: PreviewGates | null;
  previewPipes: PreviewPipes | null;
  deviceRequests: DeviceRequests | null;
  codeIndexSchedulers: Map<string, CodeIndexReindexScheduler> | null;
  codeIndexStores: Map<string, CodeIndexStore> | null;
  nativeDriver: NativeAgentDriver | undefined;
  claudeDriver: ClaudeCodeAgentDriver | undefined;
  pluginHost: DaemonPluginHost | undefined;
  execution: DaemonExecutionRuntime | undefined;
}

export function createEmptyCleanupRefs(): DaemonCleanupRefs {
  return {
    homeLock: null,
    writtenFolders: null,
    sink: null,
    draftsOfDeletedChats: null,
    projectPlaces: null,
    secrets: null,
    decisionLog: null,
    engine: null,
    hub: null,
    registry: null,
    relayReachability: null,
    settingSubscribers: null,
    unsubRuntime: null,
    autoUpdater: null,
    browserSessionSweepTimer: null,
    idleMaintenanceTimer: null,
    calibrationWatcher: null,
    servers: [],
    startNotice: null,
    mcpClients: null,
    disposeMcpReconnectTimers: null,
    universalHttpMcp: null,
    drivers: null,
    auth: null,
    activeDriverSessions: null,
    activePreviewTunnels: null,
    previewGates: null,
    previewPipes: null,
    deviceRequests: null,
    codeIndexSchedulers: null,
    codeIndexStores: null,
    nativeDriver: undefined,
    claudeDriver: undefined,
    pluginHost: undefined,
    execution: undefined,
  };
}

/**
 * Takes no new connections any more, and closes each open one as soon as nothing is answered on it. Once Bun has stopped
 * listening, its own `stop(true)` leaves them open. This process can stay for a while after its service has ended, until the
 * next version runs, and whoever asked again on such a connection would get this service instead of that one.
 */
function endServer(server: ReturnType<typeof Bun.serve<WsData>>): void {
  const close = (): void => { server.closeIdleConnections(); };
  const again = setInterval(close, CLOSE_EVERY_MS);
  again.unref();
  void server.stop(false).then(() => {
    clearInterval(again);
    close();
  });
  close();
}

/**
 * Ends the plugins. The function it returns settles when each has saved what it wants to keep, and tells which of them take
 * their time for it: here, and to whoever asks what the service does.
 */
function endPlugins(host: DaemonPluginHost, say: (line: string) => void, homeLock: HeldHomeLock | null): () => Promise<void> {
  const saved = host.dispose().catch(() => {});
  return async () => {
    const tell = setTimeout(() => {
      const names = host.stillSaving.map((name) => `"${name}"`);
      const line = names.length === 1
        ? `Waiting until the plugin ${names[0]} has saved what it wants to keep…`
        : `Waiting until these plugins have saved what they want to keep: ${names.join(', ')}…`;
      say(line);
      try { homeLock?.noteService('ending', line); } catch { /* ignore */ }
    }, SAY_AFTER_MS);
    await saved;
    clearTimeout(tell);
  };
}

function stopServers({ servers }: DaemonCleanupRefs): void {
  for (const server of servers) {
    try { void server.stop(true); } catch { /* ignore */ }
  }
}

export function createDaemonStopper(deps: {
  readonly options: DaemonOptions;
  readonly discoveryPath: string;
  readonly live: DaemonLiveServices;
  readonly daemonShutdownAbort: AbortController;
  readonly cleanupRefs: DaemonCleanupRefs;
  readonly subscriptionFlows: SubscriptionFlowTracker;
  readonly setRelayReachabilityController: (next: RelayReachabilityController | null) => void;
  readonly settingSubscribers: Map<string, Set<(newValue: unknown) => void>>;
  readonly browserSessionSweepTimer: ReturnType<typeof setInterval>;
  readonly auth: DaemonAuthManager;
  readonly autoUpdater: DaemonAutoUpdater;
  readonly unsubRuntimeEvents: () => void;
  readonly activePreviewTunnels: Set<PreviewTunnelSession>;
  readonly hub: KernelWsHub;
  readonly deviceRequests: DeviceRequests;
  readonly pluginHost: DaemonPluginHost;
  readonly engine: SessionEngine;
  readonly activeDriverSessions: Map<string, ActiveDriverSessionEntry>;
  readonly idleDriverSessions: IdleDriverSessions;
  readonly channelReplies: Pick<ChannelReplies, 'allSent'>;
  /** Undefined when there is no need to wait for another machine. */
  readonly handOverChats: () => ChatsHandover | undefined;
  /** Gives the other machines what the assistant's files have become, once no reply runs any more. */
  readonly handOverAssistantFiles: () => Promise<void>;
  /** Gives them the rest of its chat, and lets one of them go on. */
  readonly handOverAssistant: () => Promise<void>;
  readonly nativeDriver: NativeAgentDriver | undefined;
  readonly claudeDriver: ClaudeCodeAgentDriver | undefined;
  readonly drivers: DriverRegistry;
  readonly mcpClients: Map<string, McpClientEntry>;
  readonly disposeMcpReconnectTimers: () => Promise<void>;
  readonly codeIndexSchedulers: Map<string, CodeIndexReindexScheduler>;
  readonly codeIndexStores: Map<string, CodeIndexStore>;
  readonly universalHttpMcp: ReturnType<typeof createUniversalHttpMcpHandler>;
  readonly turnPipeline: DaemonTurnPipeline;
  readonly registry: ModuleRegistry;
  readonly decisionLog: SqliteDecisionLog;
  readonly sink: EventSink;
  readonly secrets: EncryptedSecretsStore;
}): () => Promise<void> {
  const {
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
    handOverChats,
    handOverAssistantFiles,
    handOverAssistant,
    nativeDriver,
    claudeDriver,
    drivers,
    mcpClients,
    disposeMcpReconnectTimers,
    codeIndexSchedulers,
    codeIndexStores,
    universalHttpMcp,
    turnPipeline,
    registry,
    decisionLog,
    sink,
    secrets,
  } = deps;

  const stop = (): Promise<void> => {
    live.daemonStopped = true;
    try { cleanupRefs.homeLock?.noteService('ending'); } catch { /* ignore */ }
    // Before the steps are cut off, so that their runs stay unfinished and go on after the restart.
    try { live.workflowsEngine?.dispose(); } catch { /* ignore */ }
    const say = onceEach((line) => console.error(line));
    const commandsFinished = letCommandsFinish(say);
    daemonShutdownAbort.abort();
    return (async () => {
      const STOP_PHASE_DEADLINE_MS = 6_000;
      const runBoundedPhase = async (tasks: readonly Promise<unknown>[], deadlineMs = STOP_PHASE_DEADLINE_MS): Promise<void> => {
        if (tasks.length === 0) return;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            Promise.allSettled(tasks),
            // It keeps the program from ending before the rest is done, when nothing else does.
            new Promise<void>((resolveDeadline) => { timer = setTimeout(resolveDeadline, deadlineMs); }),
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
        cleanupRefs.calibrationWatcher?.close();
        cleanupRefs.calibrationWatcher = null;
      } catch { /* ignore */ }
      try {
        clearInterval(browserSessionSweepTimer);
        cleanupRefs.browserSessionSweepTimer = null;
      } catch { /* ignore */ }
      try {
        if (cleanupRefs.idleMaintenanceTimer) {
          clearInterval(cleanupRefs.idleMaintenanceTimer);
          cleanupRefs.idleMaintenanceTimer = null;
        }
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
      // The rest signed in with the key of the service, as the terminal app does
      for (const client of [...auth.activeLiveWsClients]) {
        try { client.close(); } catch { /* ignore */ }
      }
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
        try { tunnel.close(1001, 'GoodVibes is stopping.'); } catch { /* ignore */ }
      }
      activePreviewTunnels.clear();
      cleanupRefs.previewGates?.close();
      cleanupRefs.previewPipes?.close();
      // Stop listening for new HTTP/WS connections and detach live WS hub clients immediately before async teardown
      try { cleanupRefs.servers.forEach(endServer); } catch { /* ignore */ }
      try { hub.dispose(); } catch { /* ignore */ }
      deviceRequests.stop();
      const pluginsSaved = endPlugins(pluginHost, say, cleanupRefs.homeLock);
      try { sink.markTurnsStopped(); } catch { /* ignore */ }
      try { engine.dispose(); } catch { /* ignore */ }
      idleDriverSessions.clear();
      const activeDriverEntries = [...activeDriverSessions.values()];
      activeDriverSessions.clear();
      await runBoundedPhase([
        // Programs closed before now, and starts that were stopped.
        idleDriverSessions.allEnded(),
        channelReplies.allSent(),
        ...activeDriverEntries.map((ds) =>
          Promise.resolve()
            .then(() => ds.session.stop())
            .catch(() => {}),
        ),
      ]);
      await runBoundedPhase([handOverAssistantFiles()]);
      await runBoundedPhase([handOverAssistant()]);
      for (const fid of [...subscriptionFlows.activeSubscriptionFlows.keys()]) {
        try { subscriptionFlows.cleanupSubscriptionFlow(fid); } catch { /* ignore */ }
      }
      subscriptionFlows.activeSubscriptionFlows.clear();
      for (const fid of [...subscriptionFlows.drainingSubscriptionServers.keys()]) {
        try { subscriptionFlows.stopDrainingSubscriptionServers(fid); } catch { /* ignore */ }
      }
      try { nativeDriver?.dispose(); } catch { /* ignore */ }
      try { claudeDriver?.dispose(); } catch { /* ignore */ }
      for (const d of drivers.list()) {
        if (d === nativeDriver || d === claudeDriver) continue;
        try { d.dispose?.(); } catch { /* ignore */ }
      }
      await runBoundedPhase([remainsEnded()]);
      const mcpClientEntries = [...mcpClients.values()];
      mcpClients.clear();
      await runBoundedPhase([
        disposeMcpReconnectTimers(),
        ...mcpClientEntries.map((entry) =>
          Promise.resolve()
            .then(() => entry.client.stop())
            .catch(() => {}),
        ),
      ]);
      for (const sched of [...codeIndexSchedulers.values()]) {
        try { sched.dispose(); } catch { /* ignore */ }
      }
      codeIndexSchedulers.clear();
      for (const codeIdx of [...codeIndexStores.values()]) {
        try { codeIdx.close(); } catch { /* ignore */ }
      }
      codeIndexStores.clear();
      try { universalHttpMcp.close(); } catch { /* ignore */ }
      await runBoundedPhase([Promise.resolve(cleanupRefs.execution?.dispose())]);
      try { turnPipeline.clearAllCoreToolState(); } catch { /* ignore */ }
      try { stopAllBackgroundProcesses(); } catch { /* ignore */ }
      // One that does not end must not keep the rest from being stored, which may take any time.
      await runBoundedPhase([registry.disposeAll()], MODULES_END_WITHIN_MS);
      stopServers(cleanupRefs);
      try { decisionLog[Symbol.dispose](); } catch { /* ignore */ }
      cleanupRefs.decisionLog = null;
      await pluginsSaved();
      await secrets.allWritten();
      try { await sink.closeAsync(); } catch { /* ignore */ }
      await cleanupRefs.draftsOfDeletedChats?.allForgotten();
      cleanupRefs.projectPlaces?.stop();
      try { secrets.dispose(); } catch { /* ignore */ }
      cleanupRefs.secrets = null;
      // Last, because everything is stored now, however long this takes.
      await Promise.all([commandsFinished(), endRestOfService(say)].map((job) => job.catch(() => {})));
      // Unlink discovery file BEFORE releasing `homeLock` so a replacement daemon cannot race and lose its new `daemon.json`
      if (options.writeDiscoveryFile !== false && existsSync(discoveryPath)) {
        try {
          const parsed = JSON.parse(readFileSync(discoveryPath, 'utf8')) as { pid?: number };
          if (parsed.pid === process.pid) {
            rmSync(discoveryPath, { force: true });
          }
        } catch { /* ignore */ }
      }
      try { cleanupRefs.writtenFolders?.close(); } catch { /* ignore */ }
      try { cleanupRefs.homeLock?.release(); } catch { /* ignore */ }
    })();
  };
  const handover = (): ChatsHandover | undefined => {
    try {
      return handOverChats();
    } catch {
      return undefined;
    }
  };
  /**
   * Everything still runs until then, but whoever looks from outside sees at once that this GoodVibes ends. Told once more
   * to end, it waits no longer: a message without an answer is answered after the next start.
   */
  const untilHandedOver = async ({ to, done }: ChatsHandover): Promise<void> => {
    const waitsFor = `Waiting until ${to} answers your chats…`;
    try { cleanupRefs.homeLock?.noteService('ending', waitsFor); } catch { /* ignore */ }
    // Whatever it installed now would start GoodVibes again.
    try { autoUpdater.stop(); } catch { /* ignore */ }
    sink.setEndsAfter(waitsFor);
    auth.broadcastCustomEvent({ type: 'service.ending', waitsFor }, { adminOnly: true });
    const say = setTimeout(() => {
      console.error(process.stderr.isTTY ? `${waitsFor} To end it at once, press Ctrl+C again.` : waitsFor);
    }, SAY_AFTER_MS);
    let endNow = (): void => {};
    const isToldAgain = new Promise<void>((resolve) => { endNow = resolve; });
    // Not SIGHUP: closing a terminal window sends it more than once.
    process.on('SIGINT', endNow).on('SIGTERM', endNow);
    await Promise.race([done.catch(() => {}), isToldAgain]);
    process.off('SIGINT', endNow).off('SIGTERM', endNow);
    clearTimeout(say);
  };
  let stopPromise: Promise<void> | null = null;
  return () => {
    if (stopPromise) return stopPromise;
    const handsOver = handover();
    stopPromise = handsOver ? untilHandedOver(handsOver).catch(() => {}).then(stop) : stop();
    return stopPromise;
  };
}

export async function cleanupFailedStartup(deps: {
  readonly live: DaemonLiveServices;
  readonly daemonShutdownAbort: AbortController;
  readonly cleanupRefs: DaemonCleanupRefs;
  readonly subscriptionFlows: SubscriptionFlowTracker;
}): Promise<void> {
  const { live, daemonShutdownAbort, cleanupRefs, subscriptionFlows } = deps;
  live.daemonStopped = true;
  await cleanupRefs.startNotice?.stop();
  stopServers(cleanupRefs);
  cleanupRefs.servers = [];
  try { daemonShutdownAbort.abort(); } catch { /* ignore */ }
  try {
    cleanupRefs.relayReachability?.dispose();
    cleanupRefs.relayReachability = null;
  } catch { /* ignore */ }
  try { cleanupRefs.settingSubscribers?.clear(); } catch { /* ignore */ }
  try {
    cleanupRefs.calibrationWatcher?.close();
    cleanupRefs.calibrationWatcher = null;
  } catch { /* ignore */ }
  try {
    if (cleanupRefs.browserSessionSweepTimer) {
      clearInterval(cleanupRefs.browserSessionSweepTimer);
      cleanupRefs.browserSessionSweepTimer = null;
    }
  } catch { /* ignore */ }
  try {
    if (cleanupRefs.idleMaintenanceTimer) {
      clearInterval(cleanupRefs.idleMaintenanceTimer);
      cleanupRefs.idleMaintenanceTimer = null;
    }
  } catch { /* ignore */ }
  try { cleanupRefs.autoUpdater?.stop(); } catch { /* ignore */ }
  try { cleanupRefs.unsubRuntime?.(); } catch { /* ignore */ }
  if (cleanupRefs.auth) {
    for (const sse of [...cleanupRefs.auth.activeSseClients]) {
      try { sse.close(); } catch { /* ignore */ }
    }
    cleanupRefs.auth.activeSseClients.clear();
    for (const outbox of [...cleanupRefs.auth.activeWsOutboxes]) {
      try { outbox.close(); } catch { /* ignore */ }
    }
    cleanupRefs.auth.activeWsOutboxes.clear();
    try { cleanupRefs.auth.browserSessions.clear(); } catch { /* ignore */ }
    try { cleanupRefs.auth.wsTickets.clear(); } catch { /* ignore */ }
    try { cleanupRefs.auth.activeCookieWsClosers.clear(); } catch { /* ignore */ }
    try { cleanupRefs.auth.activeDeviceWsEntries.clear(); } catch { /* ignore */ }
    try { cleanupRefs.auth.activeLiveWsClients.clear(); } catch { /* ignore */ }
    try { cleanupRefs.auth.activeRelayCodeWsEntries.clear(); } catch { /* ignore */ }
  }
  if (cleanupRefs.activePreviewTunnels) {
    for (const tunnel of [...cleanupRefs.activePreviewTunnels]) {
      try { tunnel.close(1001, 'Daemon startup failed'); } catch { /* ignore */ }
    }
    cleanupRefs.activePreviewTunnels.clear();
  }
  cleanupRefs.previewGates?.close();
  cleanupRefs.previewPipes?.close();
  cleanupRefs.deviceRequests?.stop();
  const say = onceEach((line) => console.error(line));
  const pluginsSaved = cleanupRefs.pluginHost && endPlugins(cleanupRefs.pluginHost, say, cleanupRefs.homeLock);
  try { cleanupRefs.engine?.dispose(); } catch { /* ignore */ }
  if (cleanupRefs.activeDriverSessions) {
    for (const ds of [...cleanupRefs.activeDriverSessions.values()]) {
      try { await ds.session.stop(); } catch { /* ignore */ }
    }
    cleanupRefs.activeDriverSessions.clear();
  }
  for (const fid of [...subscriptionFlows.activeSubscriptionFlows.keys()]) {
    try { subscriptionFlows.cleanupSubscriptionFlow(fid); } catch { /* ignore */ }
  }
  subscriptionFlows.activeSubscriptionFlows.clear();
  for (const fid of [...subscriptionFlows.drainingSubscriptionServers.keys()]) {
    try { subscriptionFlows.stopDrainingSubscriptionServers(fid); } catch { /* ignore */ }
  }
  try { cleanupRefs.nativeDriver?.dispose(); } catch { /* ignore */ }
  try { cleanupRefs.claudeDriver?.dispose(); } catch { /* ignore */ }
  if (cleanupRefs.drivers) {
    for (const d of cleanupRefs.drivers.list()) {
      if (d === cleanupRefs.nativeDriver || d === cleanupRefs.claudeDriver) continue;
      try { d.dispose?.(); } catch { /* ignore */ }
    }
  }
  try {
    cleanupRefs.disposeMcpReconnectTimers?.();
    cleanupRefs.disposeMcpReconnectTimers = null;
  } catch { /* ignore */ }
  if (cleanupRefs.mcpClients) {
    for (const entry of [...cleanupRefs.mcpClients.values()]) {
      try { await entry.client.stop(); } catch { /* ignore */ }
    }
    cleanupRefs.mcpClients.clear();
  }
  if (cleanupRefs.codeIndexSchedulers) {
    for (const sched of [...cleanupRefs.codeIndexSchedulers.values()]) {
      try { sched.dispose(); } catch { /* ignore */ }
    }
    cleanupRefs.codeIndexSchedulers.clear();
  }
  if (cleanupRefs.codeIndexStores) {
    for (const codeIdx of [...cleanupRefs.codeIndexStores.values()]) {
      try { codeIdx.close(); } catch { /* ignore */ }
    }
    cleanupRefs.codeIndexStores.clear();
  }
  try { cleanupRefs.universalHttpMcp?.close(); } catch { /* ignore */ }
  const commandsFinished = letCommandsFinish(say);
  try { await cleanupRefs.execution?.dispose(); } catch { /* ignore */ }
  try { stopAllBackgroundProcesses(); } catch { /* ignore */ }
  try { cleanupRefs.hub?.dispose(); } catch { /* ignore */ }
  try { await cleanupRefs.registry?.disposeAll(); } catch { /* ignore */ }
  try { cleanupRefs.decisionLog?.[Symbol.dispose](); } catch { /* ignore */ }
  await pluginsSaved?.();
  await cleanupRefs.secrets?.allWritten();
  try { cleanupRefs.sink?.close(); } catch { /* ignore */ }
  cleanupRefs.projectPlaces?.stop();
  try { cleanupRefs.secrets?.dispose(); } catch { /* ignore */ }
  cleanupRefs.secrets = null;
  try { cleanupRefs.writtenFolders?.close(); } catch { /* ignore */ }
  await Promise.all([commandsFinished(), endRestOfService(say)].map((job) => job.catch(() => {})));
  try { cleanupRefs.homeLock?.release(); } catch { /* ignore */ }
}
