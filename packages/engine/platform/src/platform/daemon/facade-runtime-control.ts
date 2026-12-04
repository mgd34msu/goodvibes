import { existsSync } from 'node:fs';
import { markUnservedGatewayMethods } from '../control-plane/method-catalog-route-reconcile.js';
import { sayCarriedForwardNow } from '../state/carried-forward.js';
import { attributeOldProjectMemory } from '../state/memory-project.js';
import { setOwnerChannelConversationReader } from '../security/turn-input-party.js';
import { GlobalNetworkTransportInstaller } from '../runtime/network/index.js';
import { runInJudgmentRuntime, type JudgmentRuntimeScope } from '../runtime/judgment-runtime-scope.js';
import { buildDaemonRelayReachability, relayRequestFactsFrom } from '../relay/daemon-wiring.js';
import type { RelayReachability } from '../relay/reachability.js';
import { recoverGitHubReplies, resolveGitHubToken, type GitHubReplyOperation } from '../adapters/github/index.js';
import type { ChannelHealthWatcher } from '../channels/index.js';
import type { AgentEvent } from '../../events/agents.js';
import { logger } from '../utils/logger.js';
import { summarizeError } from '../utils/error-display.js';
import { releaseDaemonActivityLog, runDaemonBootGuarantees } from './facade-boot-guarantees.js';
import type { ClusterCoordinator } from './facade-cluster.js';
import {
  registerDaemonHeartbeatWatcher,
  runDaemonSessionStoreBoot,
  type DaemonLifecycleRuntime,
  type NativeHandover,
} from './facade-lifecycle.js';
import type { DaemonListenerController } from './facade-listener.js';
import type { DaemonFacadeRuntimeOps, DaemonServerConfig } from './facade-runtime-ops.js';
import type { DaemonFacadeCollaborators, ResolvedDaemonFacadeRuntime } from './facade-types.js';
import { reportHostedSessionRestore } from './hosted-sessions-composition.js';
import { daemonOperationLog, daemonOperationsPath } from './operations-log.js';
import { createOwnerChannelConversationReader } from './owner-channel-conversation.js';
import { daemonReceiptStoreAt, daemonReceiptsPath } from './receipts.js';

type StartupOwner =
  | 'session broker'
  | 'approval broker'
  | 'channel policy'
  | 'automation manager'
  | 'distributed runtime'
  | 'cluster rollback';

interface StartupDrain {
  readonly pending: Set<Promise<void>>;
  readonly failures: Map<StartupOwner, Error>;
}

export interface DaemonRuntimeControllerDeps {
  readonly config: DaemonServerConfig;
  readonly runtime: ResolvedDaemonFacadeRuntime;
  readonly collaborators: DaemonFacadeCollaborators;
  readonly channelHealth: ChannelHealthWatcher;
  readonly clusterCoordinator: ClusterCoordinator;
  readonly lifecycle: DaemonLifecycleRuntime | null;
  readonly listener: DaemonListenerController;
  readonly ops: DaemonFacadeRuntimeOps;
  readonly judgmentRuntime: JudgmentRuntimeScope;
  readonly isEnabled: () => boolean;
  readonly getAuthToken: () => string | null;
  readonly agentTaskAdapterUnsub: () => void;
  readonly processTaskAdapterUnsub: () => void;
}

/**
 * Owns the daemon's start sequence, runtime subscriber attachment, boot
 * recovery tasks, outbound relay reachability lifecycle, failed-start
 * rollback, host startup completion, restart admission draining, and
 * graceful / handover shutdown.
 */
export class DaemonRuntimeController {
  private startingPromise: Promise<void | NativeHandover> | null = null;
  private stoppingRuntime: Promise<void> | null = null;
  /**
   * True once stop() tore this daemon down; cleared by a successful bind.
   * Teardown was gated on `server === null`, which conflated "never bound a
   * socket" with "has nothing to release". The constructor starts the
   * companion-chat GC sweep and the batch tick, so enable() plus a failed or
   * never-called start() left both running with no reachable stop. What must
   * not run twice is the teardown, so that is what this guards.
   */
  private tornDownValue = false;
  /** External stop/fence retires a pending boot; its own native handover does not. */
  private externalStopEpoch = 0;
  private hostStartupCompleted = false;
  private hostedSessionsRestored = false;
  private owedChannelRepliesResent = false;
  private unservedMethodsMarked = false;
  private nativeStartupHandover: Exclude<ReturnType<DaemonLifecycleRuntime['activateNativeLifecycle']>, void> | undefined;
  private readonly bootRecoveryTasks = new Set<Promise<unknown>>();
  // Per-daemon ownership of async manager startups and the first cluster rollback stop.
  // A fail-fast join cannot retire sibling acquisitions or the first rollback stop.
  private readonly startupDrain: StartupDrain = { pending: new Set(), failures: new Map() };
  /** Ends the subscription that settles channel replies on each agent's terminal event. */
  private replySettlement: (() => void) | null = null;
  private approvalBrokerUnsubscribe: (() => void) | null = null;
  /** Stops the surface registry publishing surface changes on the runtime bus; cleared on stop(). */
  private surfaceEventsDetach: (() => void) | null = null;
  private ownerChannelReaderDetach: (() => void) | null = null;
  private relayReachability: RelayReachability | null = null;
  /** Ends the subscriptions that bring the relay registration in line with relay.enabled, relay.url and the relay-connect flag. */
  private relaySettingsUnsubscribe: (() => void) | null = null;
  private agentTaskAdapterUnsub: (() => void) | null;
  /** Detaches the background-process task rows from the process manager. */
  private processTaskAdapterUnsub: (() => void) | null;
  private readonly nativeHandoverDrain: DaemonServerConfig['drainForNativeHandover'];
  private readonly deferNativeActivationUntilHostReady: boolean;

  constructor(private readonly deps: DaemonRuntimeControllerDeps) {
    this.nativeHandoverDrain = deps.config.drainForNativeHandover;
    this.deferNativeActivationUntilHostReady = deps.config.deferNativeActivationUntilHostReady === true;
    this.agentTaskAdapterUnsub = deps.agentTaskAdapterUnsub;
    this.processTaskAdapterUnsub = deps.processTaskAdapterUnsub;
  }

  get isTornDown(): boolean {
    return this.tornDownValue;
  }

  getRelayReachability(): RelayReachability | null {
    return this.relayReachability;
  }

  /**
   * Start the daemon. Refuses to start if not explicitly enabled.
   */
  async start(): Promise<void | NativeHandover> {
    if (this.startingPromise) return this.startingPromise;
    const run = runInJudgmentRuntime(this.deps.judgmentRuntime, () => this.startInJudgmentRuntime());
    this.startingPromise = run;
    try {
      return await run;
    } finally {
      if (this.startingPromise === run) this.startingPromise = null;
    }
  }

  /**
   * The composing host calls this after its additional listeners and boot
   * tasks settle. An immediate promotion owns the same awaitable handover as
   * startup rollback; no caller may continue starting work after that result.
   */
  completeHostStartup(): void | NativeHandover {
    if (this.nativeStartupHandover) return this.nativeStartupHandover;
    // A host that fenced admission is shutting down; arming the updater or a service handover now would race its stop.
    if (this.deps.listener.isRestartClosed) return;
    if (!this.deps.listener.isRunning || this.tornDownValue || this.stoppingRuntime) {
      throw new Error('Daemon native lifecycle cannot activate before its serving runtime is ready');
    }
    if (!this.hostStartupCompleted) {
      // Only the complete host boot resets the failed-start streak and records
      // startup announcements. A live socket alone does not prove readiness.
      this.hostStartupCompleted = true;
      try { this.deps.lifecycle?.onStarted(true); }
      catch (error) { this.hostStartupCompleted = false; throw error; }
      if (!this.deps.listener.isRunning || this.tornDownValue || this.stoppingRuntime) {
        throw new Error('Daemon serving runtime retired during startup completion');
      }
    }
    const outcome = this.deps.lifecycle?.activateNativeLifecycle();
    if (outcome) this.nativeStartupHandover = outcome;
    return outcome;
  }

  /**
   * Permanently fence config restart and native startup admission. Cancelled
   * native reservations remain owned through waitForRestart(). Hosts call this
   * synchronously before draining consumers, then await and stop resources.
   */
  fenceRestartAdmission(): void {
    this.deps.listener.fenceRestart();
    this.externalStopEpoch++;
    this.deps.listener.detachConfigWatcher();
    this.deps.lifecycle?.beginStopping(false);
  }

  /**
   * Wait for admitted startup, rollback and config-driven restart work.
   * Failed startup remains fail-fast; owners await this barrier before stopping
   * borrowed dependencies. Rejected operations retain fixed diagnostic labels.
   */
  async waitForRestart(): Promise<void> {
    // Loop also includes work admitted by a failed/chained restart or rollback.
    let restartFailed = false;
    while (this.deps.listener.pendingRestart || this.startupDrain.pending.size) {
      const pending = [...this.startupDrain.pending];
      const restart = this.deps.listener.pendingRestart;
      // Pending startup observations never reject; their fixed failures are
      // retained separately. A restart failure must not bypass their drain.
      if (restart) pending.push(restart.catch(() => { restartFailed = true; }));
      await Promise.all(pending);
    }
    const failures: unknown[] = [...this.startupDrain.failures.values()];
    if (restartFailed) failures.push(new Error('Daemon config restart failed'));
    if (this.deps.listener.isRestartClosed) {
      try { await this.deps.lifecycle?.drainHandovers(false); }
      catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, 'Daemon startup drain failed');
  }

  async stop(): Promise<void> {
    await this.stopRuntime(false);
  }

  stopRuntime(forHandover: boolean): Promise<void> {
    if (!forHandover) this.externalStopEpoch++;
    if (this.stoppingRuntime) {
      // A handover's own close must not wait on an external close that is
      // itself draining that handover. Preserve the lifecycle's existing
      // forHandover bypass while ordinary callers share the teardown drain.
      if (forHandover) return this.performStopRuntime(true);
      this.deps.lifecycle?.beginStopping(false);
      return this.stoppingRuntime.then(() => this.deps.lifecycle?.drainHandovers(false));
    }
    const stopped = Promise.withResolvers<void>();
    this.stoppingRuntime = stopped.promise;
    // Invoke synchronously: settings retirement and proposal admission closure
    // still precede re-entrant callbacks and the first teardown await.
    void this.performStopRuntime(forHandover).finally(() => this.deps.collaborators.workProposals.flush()).then(() => {
      this.stoppingRuntime = null;
      stopped.resolve();
    }, (error: unknown) => {
      this.stoppingRuntime = null;
      stopped.reject(error);
    });
    return stopped.promise;
  }

  private ownStartup(label: StartupOwner, action: () => Promise<void>): Promise<void> {
    const state = this.startupDrain;
    // Defer invocation until ownership is recorded, including synchronous throws.
    const result = Promise.resolve().then(action).catch((error: unknown) => {
      // The owner's own sentence names what to repair (a store file, a record id),
      // so it is kept. Only a real Error is read: a thrown non-error may carry
      // getters, and the label alone still names the owner.
      const reason = error instanceof Error ? error.message : 'it threw a value that is not an error';
      const failure = new Error(`Daemon ${label} did not start: ${reason}`, { cause: error });
      state.failures.set(label, failure);
      throw failure;
    });
    const settled = result.then(() => {}, () => {});
    state.pending.add(settled);
    void settled.then(() => { state.pending.delete(settled); });
    return result;
  }

  private async startInJudgmentRuntime(): Promise<void | NativeHandover> {
    const { runtime, collaborators, listener, ops, lifecycle } = this.deps;
    const stopEpoch = this.externalStopEpoch;
    await listener.pendingRestart;
    await this.stoppingRuntime;
    if (this.externalStopEpoch !== stopEpoch || listener.isRestartClosed) return;
    if (!listener.isRunning) listener.clearSettingsLifetime();
    // Guarantees the daemon refuses to inherit from its host; see
    // facade-boot-guarantees.ts for why each one is owned here and why order matters.
    await runDaemonBootGuarantees(runtime.configManager, runtime.runtimeServices);
    if (this.externalStopEpoch !== stopEpoch || listener.isRestartClosed) return;
    if (!this.deps.isEnabled()) {
      logger.info('Daemon mode is disabled (daemon.enabled=false). It is on by default.');
      return;
    }
    if (this.deps.getAuthToken() === null) {
      logger.info('DaemonServer: starting with session-based authentication via UserAuth');
    }
    if (listener.isRunning) {
      logger.info('DaemonServer: already running');
      return;
    }
    // Every handler is registered by now and the shipped host activates the
    // scope policy only after this start, so the catalog says which methods
    // this daemon cannot answer before any client reads it. Once per process:
    // one route probe per handler-less descriptor.
    if (!this.unservedMethodsMarked) {
      this.unservedMethodsMarked = true;
      const unserved = await markUnservedGatewayMethods(runtime.gatewayMethods);
      if (unserved.length > 0) {
        logger.info('DaemonServer: methods this daemon has no handler or route for are listed as not callable', { methods: unserved });
      }
      if (this.externalStopEpoch !== stopEpoch || listener.isRestartClosed) return;
    }
    // A revoked pairing, shared token or user closes that principal's connections at once.
    collaborators.controlPlaneHelper.watchRevocations();
    // Revoking the shared token replaces the value served here; a revocation recorded
    // while this daemon was not serving is completed now.
    ops.bindSharedTokenCustody();
    this.hostStartupCompleted = false;
    this.nativeStartupHandover = undefined;
    // Crash-loop guard, before anything that can fail: repeated boots that
    // never reached a fully-started daemon restore the kept previous binary
    // and hand over to it (facade-lifecycle.ts).
    const nativeHandover = await lifecycle?.onStarting();
    if (this.externalStopEpoch !== stopEpoch || listener.isRestartClosed) {
      lifecycle?.beginStopping(false);
      await lifecycle?.drainHandovers(false);
      return;
    }
    if (nativeHandover && lifecycle) {
      const drain = lifecycle.drainHandovers();
      // The host owns this drain even when startup intentionally binds no listener.
      void drain.catch(() => {});
      return Object.freeze({
        state: 'handover' as const,
        drain,
        cancel: () => lifecycle.beginStopping(false),
      });
    }

    // The most common start failure is a port already in use. Probe it before
    // any lifecycle owner is attached, so that refusal leaves nothing running.
    const transition = listener.currentTransition;
    const bindingSession = await listener.prepareInitialBinding(transition);

    this.attachRuntimeSubscribers();
    collaborators.transportEventsHelper.emitTransportInitializing();
    try {
      // A stop admitted during asynchronous boot still owns its write drain.
      await this.stoppingRuntime;
      if (!listener.isCurrentTransition(transition)) return;
      this.tornDownValue = false;
      collaborators.workProposals.startSweep();
      let binding = await bindingSession.acquire();
      if (binding === null) return;

      // Boot precondition: fold the other session stores into the store the broker serves. See daemon-session-store-boot.ts.
      await runDaemonSessionStoreBoot({ sessionBroker: runtime.sessionBroker, shellPaths: runtime.runtimeServices.shellPaths });
      await Promise.all([
        this.ownStartup('session broker', () => runtime.sessionBroker.start()),
        this.ownStartup('approval broker', () => runtime.approvalBroker.start()),
        this.ownStartup('channel policy', () => runtime.channelPolicy.start()),
        this.ownStartup('automation manager', () => runtime.automationManager.start()),
        this.ownStartup('distributed runtime', () => runtime.distributedRuntime.start()),
      ]);
      await this.deps.clusterCoordinator.start();
      this.deps.channelHealth.start(); // after the coordinator, so the first sweep sees the ingress this node actually won rather than calling every surface dead mid-election
      await runtime.companionChatManager.init();
      // Restore what survived; the report states what could not come back.
      // Once per manager: a second init (a start retried after a failure) would stack a second set of bus subscriptions and reset live entries.
      if (runtime.hostedSessions && !this.hostedSessionsRestored) {
        const restored = await runtime.hostedSessions.init();
        this.hostedSessionsRestored = true;
        reportHostedSessionRestore(restored);
      }
      // Init the canonical memory store so the daemon is a live single-writer memory service on accept (memory.records.add would else throw "not initialized" on a cold store).
      await runtime.runtimeServices.memoryStore.init();
      // Once per store: 3.5.0 "this project" records given the project they were saved in, the owner told once.
      try {
        const line = attributeOldProjectMemory(
          runtime.runtimeServices.memoryRegistry,
          runtime.runtimeServices.homeDirectory,
          runtime.runtimeServices.sessionBroker.listSessions(Number.MAX_SAFE_INTEGER),
        );
        if (line) daemonReceiptStoreAt(daemonReceiptsPath(runtime.runtimeServices.configManager)).record(line, { audience: 'owner' });
      } catch (error) {
        logger.warn('DaemonServer: old "this project" memory could not be given its project; it is given everywhere as before', { error: summarizeError(error) });
      }
      this.attachReplySettlement();
      runtime.surfaceRegistry.syncConfiguredSurfaces();
      this.startBootRecoveryTasks();
      if (runtime.configManager.get('watchers.enabled')) {
        // Each beat also compares the https certificate's renewal time with the clock (lan-https/secure-address.ts checkDue).
        registerDaemonHeartbeatWatcher(runtime.watcherRegistry, runtime.configManager, () => {
          listener.lanHttps.secureAddress.checkDue();
          runtime.automationManager.reconcileSchedules();
        });
      }
      // Trigger family. start() always runs: it recovers persisted state (so an on-exit trigger from a
      // previous boot fires its honest unknown/daemon-restart payload) and arms the supervision tick,
      // whose body no-ops while watchers.triggers.enabled is false, the flag takes effect without a restart.
      // A host that composed its own RuntimeServices without one simply gets no triggers.
      try {
        const r = runtime.triggerManager?.start();
        if (!r) {
          logger.debug('No trigger family on this runtime; skipping trigger startup.');
        } else if (r.triggersLoaded > 0 || r.triggersReaped > 0 || r.quarantined) {
          logger.info('Trigger family recovered', {
            loaded: r.triggersLoaded,
            reaped: r.triggersReaped,
            orphanedProcesses: r.orphanedProcesses.length,
            ...(r.quarantined ? { quarantined: r.quarantined } : {}),
          });
        }
      } catch (error) {
        logger.warn('Trigger family failed to start; the daemon continues without it', { error: summarizeError(error) });
      }
      // Manager startup awaits can retire an otherwise current native bind.
      // Reacquire only the listener; the initialized backend owners stay live.
      while (runtime.configManager.getConfigurationIncarnation() !== binding.incarnation) {
        await listener.detachControlPlaneListener();
        binding = await bindingSession.acquire();
        if (binding === null) return;
      }
      if (!listener.isCurrentTransition(transition) || this.tornDownValue) return;
      listener.publishServerState(true);
      listener.attachControlPlaneConfigWatcher();
      collaborators.transportEventsHelper.emitTransportConnected();
      this.startRelayReachability();
      logger.info('DaemonServer started', {
        port: listener.configuredPort,
        host: listener.boundHost,
        tlsMode: binding.tlsState.mode,
        scheme: binding.tlsState.scheme,
        trustProxy: listener.trustProxyEnabled(),
      });
      if (!this.deferNativeActivationUntilHostReady) return this.completeHostStartup();
    } catch (err) {
      return await this.rollbackFailedStart(err);
    }
  }

  private attachRuntimeSubscribers(): void {
    const { runtime, collaborators } = this.deps;
    collaborators.surfaceActionHelper.startDelegatedTelegram();
    new GlobalNetworkTransportInstaller().install(runtime.configManager);
    if (!this.approvalBrokerUnsubscribe) {
      this.approvalBrokerUnsubscribe = runtime.approvalBroker.subscribe((approval) => {
        void collaborators.surfaceDeliveryHelper.notifyApprovalUpdate(approval).catch((error: unknown) => {
          logger.warn('DaemonServer: approval notification failed', {
            approvalId: approval.id,
            error: summarizeError(error),
          });
        });
      });
    }
    runtime.routeBindings.attachRuntime({
      runtimeBus: runtime.runtimeBus,
      runtimeStore: runtime.runtimeStore,
    });
    runtime.surfaceRegistry.attachRuntime(runtime.runtimeStore);
    // Surface switches and capability changes are published, so a client of surfaces.list stays current without polling.
    this.surfaceEventsDetach ??= runtime.surfaceRegistry.attachRuntimeBus(runtime.runtimeBus);
    // As released: the owner's own message on a channel that proves its sender, in a conversation proven the owner's
    // alone, is the owner's own input (security/turn-input-party.ts, daemon/owner-channel-conversation.ts).
    this.ownerChannelReaderDetach ??= setOwnerChannelConversationReader(createOwnerChannelConversationReader({
      sessions: runtime.sessionBroker,
      routeBindings: runtime.routeBindings,
      channelPolicy: runtime.channelPolicy,
    }));
    runtime.deliveryManager.attachRuntime({
      runtimeBus: runtime.runtimeBus,
      runtimeStore: runtime.runtimeStore,
    });
    runtime.automationManager.attachRuntime({
      runtimeBus: runtime.runtimeBus,
      runtimeStore: runtime.runtimeStore,
      deliveryManager: runtime.deliveryManager,
    });
    runtime.controlPlaneGateway.attachRuntime({
      runtimeBus: runtime.runtimeBus,
      runtimeStore: runtime.runtimeStore,
    });
  }

  private attachReplySettlement(): void {
    if (this.replySettlement !== null) return;
    const { runtime, collaborators, ops } = this.deps;
    // A channel reply is settled by its agent's terminal event, the same
    // event the reply pipeline and the session broker act on; no timer.
    const settle = (agentId: unknown): void => {
      if (typeof agentId !== 'string') return;
      // After the event's other handlers, so the pipeline has taken up the final first.
      setTimeout(() => {
        void collaborators.surfaceDeliveryHelper.settleFinishedAgent(agentId, (record) => ops.syncFinishedAgentTask(record)).catch((error: unknown) => {
          logger.warn('DaemonServer: a finished agent\'s channel reply could not be settled', { agentId, error: summarizeError(error) });
        });
      }, 0);
    };
    const unsubscribes = [
      runtime.runtimeBus.on<Extract<AgentEvent, { type: 'AGENT_COMPLETED' }>>('AGENT_COMPLETED', (envelope) => settle(envelope.payload?.agentId)),
      runtime.runtimeBus.on<Extract<AgentEvent, { type: 'AGENT_FAILED' }>>('AGENT_FAILED', (envelope) => settle(envelope.payload?.agentId)),
      runtime.runtimeBus.on<Extract<AgentEvent, { type: 'AGENT_CANCELLED' }>>('AGENT_CANCELLED', (envelope) => settle(envelope.payload?.agentId)),
    ];
    this.replySettlement = () => { for (const unsubscribe of unsubscribes) unsubscribe(); };
  }

  private startBootRecoveryTasks(): void {
    const { runtime, collaborators, ops } = this.deps;
    const trackRecovery = (task: Promise<unknown>): void => {
      this.bootRecoveryTasks.add(task);
      void task.finally(() => { this.bootRecoveryTasks.delete(task); });
    };
    // Work the owner agreed to before a restart and that never started starts now.
    if (!this.owedChannelRepliesResent) {
      trackRecovery(collaborators.workProposals.init().then(() => (this.tornDownValue ? 0 : collaborators.surfaceActionHelper.resumeAgreedWork())).then((resumed) => {
        if (resumed > 0) logger.info('DaemonServer: agreed work saved before the restart was started', { resumed });
      }, (error: unknown) => {
        logger.error('DaemonServer: agreed work saved before the restart could not be started', { error: summarizeError(error) });
      }));
    }
    // Channel answers whose send the previous process died in are sent now, once per process;
    // GitHub answers owed before the restart are posted (once) or reported.
    if (!this.owedChannelRepliesResent) {
      this.owedChannelRepliesResent = true;
      // Only a home that ever owed one has the log; starting opens nothing otherwise.
      if (existsSync(daemonOperationsPath(runtime.configManager))) trackRecovery(recoverGitHubReplies({
        operations: daemonOperationLog<GitHubReplyOperation>(runtime.configManager),
        awaitAgent: async (agentId) => { await runtime.agentManager.join(agentId); return runtime.agentManager.getStatus(agentId); },
        resolveToken: () => resolveGitHubToken(runtime.serviceRegistry),
        // Events taken while the previous process held its update admission start now, once.
        trySpawnAgent: (input, logLabel, sessionId) => ops.trySpawnAgent(input, logLabel, sessionId),
      }).catch((error: unknown) => {
        logger.error('DaemonServer: GitHub answers owed before the restart could not be finished', { error: summarizeError(error) });
      }));
      trackRecovery((this.tornDownValue ? Promise.resolve(0) : collaborators.surfaceDeliveryHelper.resendOwedChannelReplies()).then((resent) => {
        if (resent > 0) logger.info('DaemonServer: channel answers owed before the restart were sent again', { resent });
      }, (error: unknown) => {
        logger.error('DaemonServer: channel answers owed before the restart could not be sent again', { error: summarizeError(error) });
      }));
    }
  }

  private startRelayReachability(): void {
    const { runtime, collaborators, ops } = this.deps;
    // Outbound relay reachability (default OFF; gated by relay.enabled + the
    // relay-connect flag + a configured relay.url). Non-blocking so a relay
    // hiccup never blocks daemon startup. The step-up gate judges a relayed
    // call by its catalog method's scopes and binds the assertion to the
    // principal that minted the challenge.
    this.relayReachability = buildDaemonRelayReachability(
      runtime.configManager,
      runtime.runtimeServices.secretsManager,
      runtime.runtimeServices.featureFlags,
      (req) => collaborators.httpRouter.handleRequest(req),
      logger,
      runtime.runtimeServices.stepUpService.createVerifier(),
      relayRequestFactsFrom(runtime.gatewayMethods, (req) => collaborators.controlPlaneHelper.authenticateRequest(req)),
      runtime.runtimeServices.stepUpService,
      ops.relayCodes,
    );
    void this.relayReachability.start().catch((error: unknown) =>
      logger.warn('DaemonServer: relay reachability failed to start', { error: summarizeError(error) }),
    );
    // A relay setting or the relay-connect flag changed while the daemon runs:
    // start, stop or restart the registration to match, without a restart.
    const reachability = this.relayReachability;
    const reconcileRelay = (): void => {
      void reachability.reconcile().catch((error: unknown) =>
        logger.warn('DaemonServer: relay reachability could not follow a relay setting change', { error: summarizeError(error) }),
      );
    };
    const relaySettingUnsubscribes = [
      runtime.configManager.subscribe('relay.enabled', reconcileRelay),
      runtime.configManager.subscribe('relay.url', reconcileRelay),
      runtime.runtimeServices.featureFlags.subscribe((flagId) => { if (flagId === 'relay-connect') reconcileRelay(); }),
    ];
    this.relaySettingsUnsubscribe = () => { for (const unsubscribe of relaySettingUnsubscribes) unsubscribe(); };
  }

  private async rollbackFailedStart(err: unknown): Promise<never> {
    const { runtime, collaborators, listener } = this.deps;
    listener.clearSettingsLifetime();
    const message = summarizeError(err);
    this.replySettlement?.();
    this.replySettlement = null;
    collaborators.workProposals.dispose();
    collaborators.surfaceDeliveryHelper.abandonPendingSurfaceReplies('the daemon failed to start before the reply was delivered');
    this.deps.channelHealth.stop();
    runtime.automationManager.stop();
    try { runtime.triggerManager?.shutdown(); } catch { /* best-effort startup rollback */ }
    if (runtime.hostedSessions && this.hostedSessionsRestored) {
      this.hostedSessionsRestored = false;
      try { runtime.hostedSessions.dispose?.(); } catch { /* best-effort startup rollback */ }
    }
    try { runtime.sessionBroker.stop?.(); } catch { /* best-effort startup rollback */ }
    try { runtime.distributedRuntime.endWaits(); } catch { /* best-effort startup rollback */ }
    // Retain the FIRST stop: the coordinator fences synchronously and later
    // stop calls may return before this admitted consumer drain finishes.
    void this.ownStartup('cluster rollback', () => this.deps.clusterCoordinator.stop('daemon start failed')).catch(() => {});
    try {
      runtime.watcherRegistry.stopWatcher('daemon-heartbeat', 'daemon-start-failed');
    } catch (cleanupError) {
      logger.warn('DaemonServer startup cleanup failed to stop heartbeat watcher', {
        error: summarizeError(cleanupError),
      });
    }
    this.approvalBrokerUnsubscribe?.();
    this.approvalBrokerUnsubscribe = null;
    this.surfaceEventsDetach?.();
    this.surfaceEventsDetach = null;
    this.ownerChannelReaderDetach?.();
    this.ownerChannelReaderDetach = null;
    collaborators.surfaceActionHelper.closeDelegatedTelegram();
    this.relaySettingsUnsubscribe?.();
    this.relaySettingsUnsubscribe = null;
    this.relayReachability?.stop();
    this.relayReachability = null;
    await listener.detachControlPlaneListener();
    listener.clearTlsState();
    listener.publishServerState(this.deps.isEnabled());
    collaborators.transportEventsHelper.emitTransportTerminalFailure(message);
    listener.clearAcceptedTransportBinding();
    const rollbackDrain = collaborators.workProposals.flush();
    // A second start must not reopen admission during failed-start cleanup.
    // An already-admitted full stop keeps ownership of its larger barrier.
    if (!this.stoppingRuntime) this.stoppingRuntime = rollbackDrain;
    try { await rollbackDrain; }
    finally { if (this.stoppingRuntime === rollbackDrain) this.stoppingRuntime = null; }
    throw err;
  }

  private async performStopRuntime(forHandover: boolean): Promise<void> {
    const { runtime, collaborators, listener, ops, lifecycle } = this.deps;
    // Every way the daemon ends comes through here; what this start carried
    // forward is said now, while the receipt store still takes it.
    sayCarriedForwardNow();
    const alreadyTornDown = this.tornDownValue;
    listener.beginStopTransition();
    collaborators.workProposals.dispose();
    this.tornDownValue = true;
    try {
      lifecycle?.beginStopping(forHandover);
    } catch (error) {
      // No resource teardown has begun. Preserve the caller's ability to retry
      // cleanup while the retired SETTINGS lifetime remains closed.
      this.tornDownValue = alreadyTornDown;
      throw error;
    }
    if (alreadyTornDown) {
      await collaborators.workProposals.flush();
      await listener.drainListener();
      if (forHandover) await this.nativeHandoverDrain?.();
      await lifecycle?.drainHandovers(forHandover);
      await runtime.closeSupplementalResources();
      if (!forHandover) releaseDaemonActivityLog(runtime.configManager);
      return;
    }

    const runtimeCloseFailures: unknown[] = [];
    // What the stop waits on, step by step, in the ordinary log at debug level: a stop that hangs names its step.
    const stepFrom = Date.now();
    const step = (label: string): void => { logger.debug(`DaemonServer stop: ${label}`, { ms: Date.now() - stepFrom }); };
    const close = async (action: () => void | Promise<void>, label?: string): Promise<void> => {
      if (label) step(`waiting on ${label}`);
      try { await action(); } catch (error) { runtimeCloseFailures.push(error); }
    };
    listener.detachConfigWatcher();
    listener.stopSecureAddressGroupShare();

    // Synchronous pre-stop teardown. Only stop the heartbeat watcher when start() engaged it (registered solely behind `watchers.enabled`); stopWatcher() runs requireFeatureGate('watcher-framework') and THROWS when that gate is off, which would break a clean shutdown of a watchers-disabled daemon. Wrapped as well because stop() is reachable on a daemon whose start() never ran, where the watcher is not registered and stopWatcher() runs its gate check before discovering that, a clean shutdown must not depend on the gate, the same stance start()'s own cleanup path takes.
    if (runtime.configManager.get('watchers.enabled')) {
      try { runtime.watcherRegistry.stopWatcher('daemon-heartbeat', 'daemon-stopped'); }
      catch (error) { logger.warn('DaemonServer: heartbeat watcher stop failed', { error: summarizeError(error) }); }
    }
    // The fleet observes triggers. Retire the owned observer before its source.
    // An injected graph remains the composing host's to close, in graph order.
    if (runtime.ownsRuntimeServices) {
      await close(() => runtime.runtimeServices.processRegistry.dispose(), 'the process registry');
      await close(async () => { runtime.triggerManager?.shutdown(); await runtime.triggerManager?.join(); }, 'the triggers');
    }
    this.deps.channelHealth.stop();
    this.replySettlement?.();
    this.replySettlement = null;
    collaborators.surfaceDeliveryHelper.abandonPendingSurfaceReplies('the daemon stopped before the reply was delivered');
    this.approvalBrokerUnsubscribe?.();
    this.approvalBrokerUnsubscribe = null;
    this.surfaceEventsDetach?.();
    this.surfaceEventsDetach = null;
    this.ownerChannelReaderDetach?.();
    this.ownerChannelReaderDetach = null;
    this.relaySettingsUnsubscribe?.();
    this.relaySettingsUnsubscribe = null;
    collaborators.stopTelemetryOptInWarning();
    this.relayReachability?.stop();
    this.relayReachability = null;
    ops.disposeRelayCodes();
    await close(() => collaborators.httpRouter.dispose(), 'the HTTP router');
    if (this.bootRecoveryTasks.size > 0) {
      await close(() => Promise.allSettled([...this.bootRecoveryTasks]).then(() => undefined), 'boot recovery tasks');
    }
    collaborators.controlPlaneHelper.dispose();
    ops.unbindSharedTokenCustody();
    collaborators.surfaceActionHelper.closeDelegatedTelegram();
    collaborators.surfaceActionHelper.closeProposalAnswers();
    step('waiting on the web chats');
    try { await runtime.companionChatManager.close(); }
    catch (error) { runtimeCloseFailures.push(error); }
    // Kill-policy sessions end here; survive-policy ones are parked with their transcript.
    const hostedSessions = runtime.hostedSessions;
    if (hostedSessions) await close(() => hostedSessions.dispose(), 'the hosted sessions');

    // Stop services with async teardown in reverse start order (sessionBroker,
    // approvalBroker, channelPolicy, distributedRuntime end when the socket closes).
    // Inbound consumers stop through the cluster gate so a clean shutdown hands the
    // role over in ~1s instead of making the next node wait out the crash timeout.
    await close(() => this.deps.clusterCoordinator.stop('daemon stop'), 'the machine group');
    runtime.automationManager.stop();
    // Tear down the adapter bus subscription and session broker GC interval.
    this.agentTaskAdapterUnsub?.();
    this.agentTaskAdapterUnsub = null;
    this.processTaskAdapterUnsub?.();
    this.processTaskAdapterUnsub = null;
    await close(() => runtime.sessionBroker.stop(), 'the session broker');
    step('waiting on the power manager');
    try {
      await runtime.runtimeServices.powerManager.stop();
    } catch (error) {
      logger.warn('DaemonServer: power-manager stop failed', { error: summarizeError(error) });
      runtimeCloseFailures.push(error);
    }
    await close(runtime.closeSupplementalResources, 'the supplemental resources');
    if (runtime.ownsRuntimeServices) {
      step('waiting on the runtime services');
      try { await runtime.runtimeServices.close(); }
      catch (error) { runtimeCloseFailures.push(error); }
    }
    if (forHandover) {
      try { await this.nativeHandoverDrain?.(); }
      catch (error) { runtimeCloseFailures.push(error); }
    }

    // Disposal closed admission synchronously. Drain the existing serialized
    // write chain before a host can remove or replace this daemon's root.
    await close(() => collaborators.workProposals.flush(), 'the work proposals');

    listener.clearTlsState();
    listener.publishServerState(this.deps.isEnabled());
    // A daemon that never listened has no disconnect to announce and no "stopped" to claim; everything above was released either way.
    await close(async () => { await listener.pendingRestart; }, 'a pending restart');
    const hadListener = listener.hasActiveOrDrainingListener;
    // Closing the listener waits for every running request: a request held open while it waits (a crashed program's
    // take of rewind questions) is ended first, or it holds the stop until its own wait runs out.
    try { runtime.runtimeServices.endLongWaits?.(); runtime.distributedRuntime.endWaits(); }
    catch (error) { logger.warn('DaemonServer: ending waiting requests failed', { error: summarizeError(error) }); }
    await close(() => listener.detachControlPlaneListener(), 'the listener and its running requests');
    step('closed');
    if (hadListener) {
      collaborators.transportEventsHelper.emitTransportDisconnected('Daemon server stopped', false);
      logger.info('DaemonServer stopped');
    } else {
      logger.debug('DaemonServer released without ever binding a socket');
    }
    listener.clearAcceptedTransportBinding();
    await close(async () => { await lifecycle?.onStopping(false, forHandover, runtimeCloseFailures.length === 0); });
    // The activity log this daemon named ends with it: a final flush that does
    // not rebuild a directory the host removes after stop. A handover keeps it
    // for the process that takes over.
    if (!forHandover) releaseDaemonActivityLog(runtime.configManager);
    if (runtimeCloseFailures.length > 0) {
      throw new AggregateError(runtimeCloseFailures, 'Daemon runtime services cleanup failed');
    }
  }
}
