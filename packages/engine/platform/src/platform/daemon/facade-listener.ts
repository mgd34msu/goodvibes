import { AsyncLocalStorage } from 'node:async_hooks';
import { DAEMON_RESTART_SETTINGS } from '../runtime/program-host-settings.js';
import { sseIdleTimeoutSeconds } from '../control-plane/index.js';
import type { ConfigKey } from '../config/schema.js';
import { isWildcardHost } from '../config/control-plane-base-url.js';
import { resolveInboundTlsContext, type ResolvedInboundTlsContext } from '../runtime/network/index.js';
import { runInJudgmentRuntime, type JudgmentRuntimeScope } from '../runtime/judgment-runtime-scope.js';
import { lanHttpsOriginOf, publicBaseUrlIsOwnOrigin } from '../pairing/web-origin.js';
import { isLoopbackHost } from '../utils/reachable-base-url.js';
import { logger } from '../utils/logger.js';
import { summarizeError } from '../utils/error-display.js';
import { bindClientAddress, bindLocalOrigin, isDirectLoopbackRequest, resolveClientAddress } from './client-address.js';
import type { DaemonControlPlaneHelper } from './control-plane.js';
import { createDaemonOwnerAlerter } from './facade-lifecycle.js';
import type {
  ControlPlaneWebSocketPeer,
  DaemonServerConfig,
  UpgradeCapableServer,
} from './facade-runtime-ops.js';
import type { ResolvedDaemonFacadeRuntime } from './facade-types.js';
import { createHostModeRestartWatcher, onEffectiveChange, RestartController } from './host-mode-watcher.js';
import { listenerWithinConfiguredHost, resolveHostBinding } from './host-resolver.js';
import { configureJudgmentRequestLifetime } from './http/judgment-request-lifetime.js';
import { readControlPlaneStreamingMode, refuseUnservedListenerRequest } from './http/listener-admission.js';
import { configureVoiceRequestLifetime } from './http/voice-request-lifetime.js';
import { SecureAddressGroupShare } from './lan-https/group-share.js';
import { LanHttpsListener, type LanHttpsState } from './lan-https/listener.js';
import { lanHttpsPageResponse } from './lan-https/page.js';
import { deliverOwnerAlert } from './owner-alert.js';
import { requirePortAvailable } from './port-check.js';
import type { DaemonSurfaceDeliveryHelper } from './surface-delivery.js';
import type { DaemonTransportEventsHelper } from './transport-events.js';

export interface DaemonListenerControllerDeps {
  readonly runtime: ResolvedDaemonFacadeRuntime;
  readonly judgmentRuntime: JudgmentRuntimeScope;
  readonly isEnabled: () => boolean;
  readonly isTornDown: () => boolean;
  readonly getSurfaceDeliveryHelper: () => DaemonSurfaceDeliveryHelper;
  readonly getTransportEventsHelper: () => DaemonTransportEventsHelper;
  readonly getControlPlaneHelper: () => DaemonControlPlaneHelper;
  readonly handleRequest: (req: Request) => Promise<Response>;
  readonly restartToApply: (label: string) => unknown;
}

export interface AcquiredInitialBinding {
  readonly tlsState: ResolvedInboundTlsContext;
  readonly incarnation: number;
}

export interface InitialBindingSession {
  acquire(): Promise<AcquiredInitialBinding | null>;
}

/**
 * Owns the daemon's control-plane HTTP/WebSocket listener, its companion LAN
 * HTTPS listener and group share, config-driven live rebinding with fallback
 * recovery, config watchers, origin/proxy checks, and answer tracking.
 */
export class DaemonListenerController {
  private server: ReturnType<typeof Bun.serve> | null = null;
  private port: number;
  private host: string;
  private acceptedTransportBinding: Pick<ResolvedDaemonFacadeRuntime, 'host' | 'port'> | null = null;
  private tlsStateValue: ResolvedInboundTlsContext | null = null;
  /** Exact serving lifetime, retired before stop callbacks and token/bind ABA. */
  private settingsLifetimeValue: object | null = null;
  /** Full stop retires pending listener acquisition, including binding ABA. */
  private listenerTransition: object = {};
  /** The detached native socket remains owned until its actual close settles. */
  private listenerDrain: Promise<void> | null = null;
  private readonly retiredListeners = new Set<ReturnType<typeof Bun.serve>>();
  /** Stops the group share of the secure address (set when the daemon has a group runtime). */
  private stopSecureAddressGroup: (() => void) | null = null;
  /** Unsubscribe from controlPlane config key watchers; cleared on stop(). */
  private configWatchUnsub: (() => void) | null = null;
  /** The answer being made in this async context (an HTTP request's or a WebSocket message's): see afterAnswers. */
  private readonly answerInMaking = new AsyncLocalStorage<{ answer?: Promise<unknown> }>();
  private ownWebUrlVerdict: { readonly key: string; readonly own: boolean } | undefined;

  /** The opt-in https listener on the local network beside the plain one (lan-https/listener.ts). */
  readonly lanHttps: LanHttpsListener;

  /**
   * The config-driven rebind cycle. Its "down" state covers a binding change
   * that could bind neither the new address nor the previous one: no listener
   * exists while the daemon is otherwise up, and correcting the setting must
   * still rebind.
   */
  private readonly restartCycle: RestartController;

  constructor(private readonly deps: DaemonListenerControllerDeps) {
    this.port = deps.runtime.port;
    this.host = deps.runtime.host;
    this.lanHttps = new LanHttpsListener({
      config: () => this.deps.runtime.configManager,
      secrets: () => this.deps.runtime.runtimeServices?.secretsManager,
      // A certificate ending soon, a renewal that failed close to the end, a node's authority set aside: one line to the owner (owner-alert.ts).
      alertOwner: (text) => {
        try {
          createDaemonOwnerAlerter(this.deps.runtime.routeBindings, this.deps.getSurfaceDeliveryHelper())(text);
        } catch (error) {
          logger.warn('DaemonServer: a secure address notice could not be sent', { error: summarizeError(error) });
        }
      },
      // A notice that must be seen: true only when an owner channel carried it (otherwise the Secure address screen shows it).
      noticeOwner: async (text) => {
        try {
          return (await deliverOwnerAlert(this.deps.runtime.routeBindings, this.deps.getSurfaceDeliveryHelper(), null, text)) !== null;
        } catch (error) {
          logger.warn('DaemonServer: a secure address notice could not be sent', { error: summarizeError(error) });
          return false;
        }
      },
    });
    this.restartCycle = new RestartController({
      isRunning: () => this.server !== null,
      run: () => {
        logger.info('DaemonServer: controlPlane binding changed, rebinding listener…');
        return this.rebindControlPlaneListener(this.listenerTransition);
      },
      onError: (err) => logger.error('DaemonServer: restart after config change failed', { error: summarizeError(err) }),
    });
  }

  /** Bound TCP port after start (resolves a `port: 0` request to the real port). */
  get boundPort(): number {
    const served = (this.server as { port?: number } | null)?.port;
    return typeof served === 'number' ? served : this.port;
  }

  /** Configured port value (may be 0 when requesting an ephemeral OS port). */
  get configuredPort(): number {
    return this.port;
  }

  /** The host the daemon is bound to. */
  get boundHost(): string {
    return this.host;
  }

  /** Protocol of the actual local listener; proxy presentation is not local TLS. */
  get boundScheme(): 'http' | 'https' {
    return this.tlsStateValue?.tls ? 'https' : 'http';
  }

  get isRunning(): boolean {
    return this.server !== null;
  }

  get settingsLifetime(): object | null {
    return this.settingsLifetimeValue;
  }

  get tlsState(): ResolvedInboundTlsContext | null {
    return this.tlsStateValue;
  }

  get pendingRestart(): Promise<void> | null {
    return this.restartCycle.pending;
  }

  get isRestartClosed(): boolean {
    return this.restartCycle.closed;
  }

  get currentTransition(): object {
    return this.listenerTransition;
  }

  get hasActiveOrDrainingListener(): boolean {
    return this.acceptedTransportBinding !== null || this.server !== null || this.listenerDrain !== null;
  }

  isCurrentTransition(transition: object): boolean {
    return this.listenerTransition === transition;
  }

  transportBinding(): Pick<ResolvedDaemonFacadeRuntime, 'host' | 'port'> {
    return this.acceptedTransportBinding ?? { host: this.boundHost, port: this.boundPort };
  }

  servingListener(): { readonly host: string; readonly port: number; readonly scheme: 'http' | 'https' } | null {
    const server = this.server;
    if (server === null) return null;
    return { host: server.hostname ?? this.host, port: this.boundPort, scheme: this.boundScheme };
  }

  /** What the LAN https listener is doing, for `webui https status` and the pairing posture. */
  lanHttpsState(): LanHttpsState {
    return this.lanHttps.state();
  }

  attachSecureAddressGroup(group: NonNullable<DaemonServerConfig['secureAddressGroup']>): void {
    const share = new SecureAddressGroupShare(group, this.lanHttps.secureAddress);
    this.stopSecureAddressGroup = share.start();
    this.lanHttps.observe((on, state) =>
      share.noteSynced(
        on,
        state.source ?? 'local-authority',
        state.from === 'this-machine' && state.source === 'lets-encrypt' ? state.hostName ?? '' : '',
      ));
  }

  stopSecureAddressGroupShare(): void {
    this.stopSecureAddressGroup?.();
    this.stopSecureAddressGroup = null;
  }

  publishServerState(enabled: boolean): void {
    this.deps.runtime.controlPlaneGateway.setServerState(
      { enabled, host: this.host, port: this.port },
      this.server !== null,
    );
  }

  refreshSettingsLifetimeOnEnable(tornDown: boolean): void {
    // Only a successful start creates a serving lifetime after retirement.
    this.settingsLifetimeValue = this.settingsLifetimeValue === null || this.server === null || tornDown ? null : {};
  }

  clearSettingsLifetime(): void {
    this.settingsLifetimeValue = null;
  }

  clearTlsState(): void {
    this.tlsStateValue = null;
  }

  clearAcceptedTransportBinding(): void {
    this.acceptedTransportBinding = null;
  }

  beginStopTransition(): void {
    // Both public and update/rollback stops retire SETTINGS before synchronous
    // abort callbacks can re-enter enable() and mint a new serving lifetime.
    this.settingsLifetimeValue = null;
    this.listenerTransition = {};
    this.restartCycle.reset();
  }

  fenceRestart(): void {
    this.restartCycle.fence();
  }

  detachConfigWatcher(): void {
    this.configWatchUnsub?.();
    this.configWatchUnsub = null;
  }

  async drainListener(): Promise<void> {
    await this.listenerDrain;
  }

  /** Whether forwarded client addresses are trusted, read from the setting at each request so a change applies at once. */
  trustProxyEnabled(): boolean {
    return Boolean(this.deps.runtime.configManager.get('controlPlane.trustProxy'));
  }

  /**
   * Probe the initial port before attaching lifecycle owners, and return a
   * stateful session that acquires (and if needed reacquires) the initial
   * binding while config incarnations stay current.
   */
  async prepareInitialBinding(transition: object): Promise<InitialBindingSession> {
    const { configManager, serveFactory } = this.deps.runtime;
    let previousBinding = this.configuredControlPlaneBinding();
    let selectedBinding = { host: this.host, port: this.port };
    let probedIncarnation = configManager.getConfigurationIncarnation();
    // Skip the OS port probe when the host injects a custom serve factory.
    if (serveFactory === Bun.serve) {
      await requirePortAvailable(this.port, this.host, 'daemon');
    }

    return {
      acquire: async (): Promise<AcquiredInitialBinding | null> => {
        while (this.listenerTransition === transition && !this.deps.isTornDown()) {
          const incarnation = configManager.getConfigurationIncarnation();
          const latestBinding = this.configuredControlPlaneBinding();
          if (latestBinding.host !== previousBinding.host || latestBinding.port !== previousBinding.port) {
            selectedBinding = latestBinding;
          }
          previousBinding = latestBinding;
          this.host = selectedBinding.host;
          this.port = selectedBinding.port;
          if (serveFactory === Bun.serve && probedIncarnation !== incarnation) {
            await requirePortAvailable(this.port, this.host, 'daemon');
            probedIncarnation = incarnation;
          }
          if (this.listenerTransition !== transition || this.deps.isTornDown()) return null;
          if (configManager.getConfigurationIncarnation() !== incarnation) continue;
          const tlsState = resolveInboundTlsContext(configManager, 'controlPlane');
          this.tlsStateValue = tlsState;
          if (await this.bindControlPlaneListener(transition, tlsState, incarnation)) {
            if (configManager.getConfigurationIncarnation() === incarnation) return { tlsState, incarnation };
            await this.detachControlPlaneListener();
          }
        }
        return null;
      },
    };
  }

  /**
   * Bind the control-plane listener and publish it. With `replacing`, the
   * listener it supersedes keeps serving until this one is published and is
   * closed only then; a candidate that cannot be bound or published leaves
   * that listener and its settings lifetime exactly as they were.
   */
  private async bindControlPlaneListener(
    transition: object,
    tlsState: ResolvedInboundTlsContext,
    incarnation: number,
    replacing?: { readonly server: ReturnType<typeof Bun.serve>; readonly lifetime: object | null; readonly retire?: boolean | undefined },
  ): Promise<boolean> {
    const { configManager, serveFactory } = this.deps.runtime;
    if (this.listenerTransition !== transition || this.deps.isTornDown()
      || configManager.getConfigurationIncarnation() !== incarnation) return false;
    const self = this;
    const lifetime = {};
    // The host this listener binds. A loopback listener is within every
    // setting, so only a wider one reads the configured host per request.
    const listenerHost = this.host;
    const listenerIsLoopback = isLoopbackHost(listenerHost);
    const outsideConfiguredHost = (): string | undefined => {
      if (listenerIsLoopback) return undefined;
      const configured = self.configuredControlPlaneBinding().host;
      return listenerWithinConfiguredHost(listenerHost, configured) ? undefined : configured;
    };
    this.settingsLifetimeValue = lifetime;
    const withdrawLifetime = (): void => {
      if (this.settingsLifetimeValue !== lifetime) return;
      this.settingsLifetimeValue = replacing && this.server === replacing.server ? replacing.lifetime : null;
    };
    try {
      // One request handler for the listener and, when switched on, the LAN https listener beside it (lan-https/listener.ts).
      const serveWith = (address: {
        readonly port: number;
        readonly hostname: string;
        readonly tls?: Bun.TLSOptions | undefined;
        readonly onRequest?: (() => void) | undefined;
      }) => serveFactory({
        port: address.port,
        hostname: address.hostname,
        // Derived from the SSE heartbeat interval so a quiet stream outlives it (Bun's 10s default would not).
        idleTimeout: sseIdleTimeoutSeconds(),
        ...(address.tls ? { tls: address.tls } : {}),
        async fetch(req: Request, server: UpgradeCapableServer): Promise<Response | undefined> {
          // The https listener's certificate is compared with the clock at each request it serves (secure-address.ts checkDue).
          address.onRequest?.();
          configureJudgmentRequestLifetime(req, server);
          configureVoiceRequestLifetime(req, server);
          // Resolved once here; every security event, the sign-in limiter and the audit read this one value.
          const peer = server.requestIP?.(req);
          const peerAddress = peer?.address;
          const clientAddress = resolveClientAddress(req, peerAddress, { trustProxy: self.trustProxyEnabled() });
          bindClientAddress(req, clientAddress);
          // The operator token is the `local` credential only on a direct connection from this machine.
          if (isDirectLoopbackRequest(req, peerAddress) && !self.publishedElsewhere()) bindLocalOrigin(req);
          // Who is served (controlPlane.enabled) and which live stream (controlPlane.streamMode), before any route.
          const unserved = refuseUnservedListenerRequest(req, {
            servesOtherMachines: configManager.get('controlPlane.enabled') === true,
            streamMode: readControlPlaneStreamingMode(configManager.get('controlPlane.streamMode')),
            peerAddress,
            clientAddress,
            outsideConfiguredHost: outsideConfiguredHost(),
          });
          if (unserved) return unserved;
          // The page and certificate a phone installs to trust the LAN https listener: public, no sign-in.
          const lanPage = await lanHttpsPageResponse(req, () => self.lanAuthorityCertificate(), () => self.lanHttpsAddress(req));
          if (lanPage) return lanPage;
          const upgrade = self.deps.getControlPlaneHelper().tryUpgradeControlPlaneWebSocket(req, server);
          if (upgrade === 'upgraded') return;
          if (upgrade) return upgrade;
          // Tracked while it is made, so a listener move this request causes waits for its answer (afterAnswers).
          return self.trackAnswer(() => runInJudgmentRuntime(self.deps.judgmentRuntime, () => self.deps.handleRequest(req)));
        },
        websocket: {
          open(ws) {
            self.deps.getControlPlaneHelper().handleControlPlaneWebSocketOpen(ws as unknown as ControlPlaneWebSocketPeer);
          },
          message(ws, message) {
            // Tracked as an HTTP request is: a listener move this message causes waits for its answer (afterAnswers).
            void self.trackAnswer(() => runInJudgmentRuntime(self.deps.judgmentRuntime, () => self.deps.getControlPlaneHelper().handleControlPlaneWebSocketMessage(
              ws as unknown as ControlPlaneWebSocketPeer,
              message,
            ).catch((error: unknown) => {
              logger.warn('DaemonServer: control-plane websocket message failed', {
                error: summarizeError(error),
              });
            })));
          },
          close(ws) {
            self.deps.getControlPlaneHelper().handleControlPlaneWebSocketClose(ws as unknown as Pick<ControlPlaneWebSocketPeer, 'data'>);
          },
        },
      });
      const server = serveWith({ port: this.port, hostname: this.host, ...(tlsState.tls ? { tls: tlsState.tls } : {}) });
      const current = (): boolean => this.listenerTransition === transition && !this.deps.isTornDown()
        && this.settingsLifetimeValue === lifetime && configManager.getConfigurationIncarnation() === incarnation;
      // Publication is async: mutations queued by the native factory retire its candidate too.
      if (current()) await Promise.resolve();
      if (!current()) {
        withdrawLifetime();
        await this.closeControlPlaneListener(server);
        return false;
      }
      this.server = server;
      this.restartCycle.setDown(false);
      this.acceptedTransportBinding = { host: this.boundHost, port: this.boundPort };
      if (replacing) {
        if (replacing.retire) this.retireListener(replacing.server);
        else await this.closeControlPlaneListener(replacing.server);
      }
      // Each bind (and so each start) makes the LAN https listener's certificate again for the addresses this machine has now.
      await this.lanHttps.sync(listenerHost, (port, tls) => serveWith({ port, hostname: listenerHost, tls, onRequest: () => this.lanHttps.noteRequest() }));
      return true;
    } catch (error) {
      withdrawLifetime();
      throw error;
    }
  }

  async detachControlPlaneListener(): Promise<void> {
    for (const retired of this.retiredListeners) void Promise.resolve(retired.stop(true)).catch(() => {});
    this.retiredListeners.clear();
    await this.lanHttps.stop(true);
    this.settingsLifetimeValue = null;
    const server = this.server;
    this.server = null;
    this.tlsStateValue = null;
    if (server === null) {
      await this.listenerDrain;
      return;
    }
    await this.closeControlPlaneListener(server);
  }

  /**
   * Subscribe to controlPlane binding keys and restart the server on change.
   * Called once from start() after the server is up. Clears itself on stop().
   */
  attachControlPlaneConfigWatcher(): void {
    if (this.restartCycle.closed) return;
    if (this.configWatchUnsub) return; // idempotent

    const { configManager, controlPlaneGateway } = this.deps.runtime;
    // The controller counts a change as live while bound, mid-cycle (so it
    // reaches the queued-change path) and after a rebind that bound nothing (so
    // a corrected setting can still bring the listener back); never after an
    // intentional stop.
    const watcher = createHostModeRestartWatcher({
      configManager,
      // The address and its TLS: a rebind reads both again (a certificate or mode change is a rebind too).
      keys: ['controlPlane.hostMode', 'controlPlane.host', 'controlPlane.port', 'controlPlane.tls.mode', 'controlPlane.tls.certFile', 'controlPlane.tls.keyFile'],
      // A change is answered before the listener moves: the write that caused it, and every request in flight with it,
      // get their answer on the connection they came on (afterAnswers); only then is the listener rebound.
      // Exception: widening to every interface with the same TLS config retires the old listener gracefully (`stop(false)`),
      // keeping in-flight requests alive while binding immediately so callers awaiting TRANSPORT_CONNECTED inside the request
      // (pairing.serve.network, pairing.handoff.create serveToNetwork, secureAddress.serve/set) never deadlock behind afterAnswers.
      onRestart: (key) => {
        const configuredHost = this.configuredControlPlaneBinding().host;
        const immediateWidening = this.wideningToEveryInterface(configuredHost)
          && (!isWildcardHost(this.host) || key === 'controlPlane.hostMode');
        if (immediateWidening) {
          this.restartCycle.request();
          return;
        }
        this.afterAnswers(() => this.restartCycle.request());
      },
      getIsRunning: () => this.restartCycle.active,
      // A write of the value a binding key already holds changes no binding: no rebind while one is bound.
      isBound: () => this.server !== null,
    });
    // The stream mode needs no rebind: the listener reads it per request; clients read it from the gateway state.
    const unsubscribeStreamMode = configManager.subscribe('controlPlane.streamMode', (mode) => {
      controlPlaneGateway.setServerState({ streamingMode: readControlPlaneStreamingMode(mode) });
    });
    // Switching the LAN https listener on or off, or moving its port, starts, restarts or stops only it: on a change of
    // value only, after the answers in flight (a write over that listener is answered on it first).
    const resyncLanHttps = (unchanged: boolean): void => {
      if (!unchanged) this.afterAnswers(() => { void this.lanHttps.resync(); });
    };
    const unsubscribeLanHttps = [
      onEffectiveChange(configManager, 'controlPlane.lanHttps.enabled', resyncLanHttps),
      onEffectiveChange(configManager, 'controlPlane.lanHttps.port', resyncLanHttps),
      // Which certificate it serves (the Secure address screen): the same resync.
      ...(['secureAddress.certificate', 'secureAddress.domain', 'secureAddress.acmeDirectory', 'secureAddress.certFile', 'secureAddress.keyFile'] as const)
        .map((key) => onEffectiveChange(configManager, key, resyncLanHttps)),
    ];
    // The webhook listener is composed at the daemon's start (on or off): switching it restarts the daemon itself,
    // after the change's answer (DAEMON_RESTART_SETTINGS; every other listener setting above rebinds in place). A write
    // of the value it already holds changes nothing to restart for.
    const unsubscribeRestart = DAEMON_RESTART_SETTINGS.map((setting) => onEffectiveChange(configManager, setting.key as ConfigKey, (unchanged) => {
      if (unchanged || !this.restartCycle.active) return;
      const outcome = this.deps.restartToApply(setting.label);
      logger.info('DaemonServer: a setting read only at start changed', { key: setting.key, outcome: outcome ?? 'no lifecycle' });
    }));
    this.configWatchUnsub = () => {
      watcher.unsubscribe();
      unsubscribeStreamMode();
      for (const stop of unsubscribeLanHttps) stop();
      for (const stop of unsubscribeRestart) stop();
    };
  }

  /** Make one answer, known as the answer in making to whatever it causes (afterAnswers). */
  private trackAnswer<T>(make: () => Promise<T> | T): Promise<T> {
    const holder: { answer?: Promise<unknown> } = {};
    const answer = this.answerInMaking.run(holder, () => Promise.resolve().then(make));
    holder.answer = answer;
    return answer;
  }

  /**
   * Run `then` once the answer of the request (or WebSocket message) that caused it has been made and handed to its
   * connection (a turn of the event loop after it settles): a setting write that moves or restarts a listener is
   * answered on the connection it came on before the listener moves, whichever door it came through. Caused by no
   * answer (a settings file edited by hand): at once. Other answers in flight are not waited for, and nothing waits on
   * a clock: the move follows the event of the causing answer.
   */
  private afterAnswers(then: () => void): void {
    const causing = this.answerInMaking.getStore()?.answer;
    if (!causing) { setImmediate(then); return; }
    void Promise.allSettled([causing]).then(() => { setImmediate(then); });
  }

  /**
   * The authority a phone installs to trust what the LAN https listener serves now (lan-https/secure-address.ts
   * authorityForPhones): this machine's own, or its lead's while it is a member of a group serving the lead's
   * certificate; null when none was made or the certificate served needs none.
   */
  private async lanAuthorityCertificate(): Promise<string | null> {
    if (!this.deps.runtime.runtimeServices?.secretsManager) return null;
    return this.lanHttps.secureAddress.authorityForPhones();
  }

  /** Where a phone that reached the plain listener at this request's host opens the LAN https listener, while it serves. */
  private lanHttpsAddress(req: Request): string | undefined {
    const state = this.lanHttps.state();
    if (!state.serving || state.port === undefined) return undefined;
    return lanHttpsOriginOf(new URL(req.url).origin, state.port);
  }

  /** True when the configured inbound TLS context matches the serving listener's TLS mode and files. */
  private sameInboundTls(): boolean {
    if (this.tlsStateValue === null) return false;
    try {
      const next = resolveInboundTlsContext(this.deps.runtime.configManager, 'controlPlane');
      return this.tlsStateValue.mode === next.mode
        && this.tlsStateValue.certFile === next.certFile
        && this.tlsStateValue.keyFile === next.keyFile;
    } catch {
      return false;
    }
  }

  /** True when the serving listener is within a new wildcard binding and keeps the same TLS config. */
  private wideningToEveryInterface(configuredHost: string): boolean {
    if (this.server === null || !isWildcardHost(configuredHost)) return false;
    if (!listenerWithinConfiguredHost(this.host, configuredHost)) return false;
    return this.sameInboundTls();
  }

  private retireListener(server: ReturnType<typeof Bun.serve>): void {
    this.retiredListeners.add(server);
    void Promise.resolve(server.stop(false)).finally(() => this.retiredListeners.delete(server));
  }

  /**
   * Stop listening on the serving listener without cutting what it is
   * answering (wideningToEveryInterface). It is closed for good, connections
   * and all, at the next detach or at stop.
   */
  private retireControlPlaneListener(): void {
    const server = this.server;
    if (server === null) return;
    void this.lanHttps.stop(true);
    this.settingsLifetimeValue = null;
    this.server = null;
    this.tlsStateValue = null;
    this.retireListener(server);
  }

  private async closeControlPlaneListener(server: ReturnType<typeof Bun.serve>): Promise<void> {
    // Reserve before invoking native close: abort callbacks can reenter stop.
    const closed = Promise.withResolvers<void>();
    const drain = closed.promise;
    this.listenerDrain = drain;
    try {
      void Promise.resolve(server.stop(true)).then(closed.resolve, closed.reject);
    } catch (error) {
      closed.reject(error);
    }
    try { await drain; }
    finally { if (this.listenerDrain === drain) this.listenerDrain = null; }
  }

  private configuredControlPlaneBinding(): ReturnType<typeof resolveHostBinding> {
    const { configManager } = this.deps.runtime;
    return resolveHostBinding(
      configManager.get('controlPlane.hostMode') ?? 'local',
      String(configManager.get('controlPlane.host') ?? '127.0.0.1'),
      Number(configManager.get('controlPlane.port') ?? 3421),
      'controlPlane',
    );
  }

  private async rebindControlPlaneListener(transition: object): Promise<void> {
    const { configManager, serveFactory } = this.deps.runtime;
    const current = (): boolean => this.listenerTransition === transition
      && !this.deps.isTornDown() && !this.restartCycle.closed;
    // The address that last served. A new binding that cannot be bound falls
    // back here, so a typo in a setting never leaves the API unreachable (and
    // therefore uncorrectable over the wire).
    const fallback = this.acceptedTransportBinding ?? (this.server !== null ? { host: this.host, port: this.boundPort } : null);
    while (current()) {
      this.restartCycle.takeDirty();
      // A different port is bound BEFORE the serving listener is released, so
      // a binding that cannot be used never takes the API down, but only while
      // the serving listener is itself within the new setting: a listener the
      // setting now refuses (every interface after a change to loopback) is
      // never kept serving while its replacement binds. The same port cannot
      // be bound twice (0.0.0.0:P and 127.0.0.1:P collide), so a host change on
      // the same port, and a TLS or mode change, release first and fall back
      // only to what the new setting allows if the new bind fails.
      const swapFrom = this.server;
      let incarnation = configManager.getConfigurationIncarnation();
      let binding = this.configuredControlPlaneBinding();
      const widening = this.wideningToEveryInterface(binding.host);
      // The served port, not the configured one: a listener bound to port 0 serves on an assigned port, and naming that port is the same address.
      const swap = swapFrom !== null && binding.port !== this.boundPort
        && listenerWithinConfiguredHost(this.host, binding.host);
      if (swap && swapFrom !== null) {
        const previous = { host: this.host, port: this.port, tlsState: this.tlsStateValue, lifetime: this.settingsLifetimeValue };
        try {
          if (serveFactory === Bun.serve) await requirePortAvailable(binding.port, binding.host, 'daemon');
          if (!current()) return;
          if (this.restartCycle.dirty || configManager.getConfigurationIncarnation() !== incarnation) continue;
          this.host = binding.host;
          this.port = binding.port;
          this.tlsStateValue = resolveInboundTlsContext(configManager, 'controlPlane');
          if (!await this.bindControlPlaneListener(transition, this.tlsStateValue, incarnation, { server: swapFrom, lifetime: previous.lifetime, retire: widening })) {
            if (this.server === swapFrom) { this.host = previous.host; this.port = previous.port; this.tlsStateValue = previous.tlsState; }
            continue;
          }
        } catch (error) {
          if (this.server === swapFrom) { this.host = previous.host; this.port = previous.port; this.tlsStateValue = previous.tlsState; }
          if (!current()) return;
          // A change that arrived while this candidate failed supersedes it.
          if (this.restartCycle.dirty) continue;
          const reason = summarizeError(error);
          logger.error('DaemonServer: the new control-plane binding could not be bound; still serving on the previous address', {
            wanted: `${binding.host}:${binding.port}`, serving: `${this.host}:${this.boundPort}`, error: reason,
          });
          this.publishServerState(this.deps.isEnabled());
          if (this.server !== null) this.deps.getTransportEventsHelper().emitTransportConnected();
          else this.deps.getTransportEventsHelper().emitTransportTerminalFailure(`control-plane listener could not bind ${binding.host}:${binding.port}: ${reason}`);
          return;
        }
      } else {
        // Widening to every interface, with the same TLS config, lets the old
        // listener finish what it is answering: every connection it holds is
        // still within the new wildcard binding. So a request that asked for
        // this (pairing.serve.network, a pairing with serveToNetwork) gets its
        // answer once the new listener is bound, instead of being cut by the
        // rebind it caused. Any narrowing closes every connection at once.
        if (widening) this.retireControlPlaneListener();
        else await this.detachControlPlaneListener();
        if (!current()) return;
        incarnation = configManager.getConfigurationIncarnation();
        binding = this.configuredControlPlaneBinding();
        try {
          if (serveFactory === Bun.serve) await requirePortAvailable(binding.port, binding.host, 'daemon');
          if (!current()) return;
          // Every watched mutation, including same-value/ABA, retires this candidate.
          if (this.restartCycle.dirty || configManager.getConfigurationIncarnation() !== incarnation) continue;
          this.host = binding.host;
          this.port = binding.port;
          this.tlsStateValue = resolveInboundTlsContext(configManager, 'controlPlane');
          if (!await this.bindControlPlaneListener(transition, this.tlsStateValue, incarnation)) continue;
        } catch (error) {
          if (!current()) return;
          // A change that arrived while this candidate failed supersedes it.
          if (this.restartCycle.dirty) continue;
          await this.recoverFromFailedRebind(transition, binding, fallback, error);
          return;
        }
      }
      if (!current()) return;
      if (configManager.getConfigurationIncarnation() !== incarnation) continue;
      this.publishServerState(this.deps.isEnabled());
      this.deps.getTransportEventsHelper().emitTransportConnected();
      if (!this.restartCycle.dirty) return;
    }
  }

  /**
   * The configured binding could not be bound. Serve on the previous address
   * again when possible; otherwise say plainly that the listener is down and
   * keep the watcher armed so a corrected setting rebinds it.
   */
  private async recoverFromFailedRebind(
    transition: object,
    attempted: { readonly host: string; readonly port: number },
    fallback: { readonly host: string; readonly port: number } | null,
    error: unknown,
  ): Promise<void> {
    const { configManager } = this.deps.runtime;
    const reason = summarizeError(error);
    const wanted = `${attempted.host}:${attempted.port}`;
    if (fallback !== null) {
      // The previous address only while the new setting still allows it;
      // otherwise this machine alone on the previous port, so the API stays
      // reachable for a correction and nothing the setting refuses is served.
      this.host = listenerWithinConfiguredHost(fallback.host, attempted.host) ? fallback.host : '127.0.0.1';
      this.port = fallback.port;
      const tlsState = resolveInboundTlsContext(configManager, 'controlPlane');
      this.tlsStateValue = tlsState;
      try {
        if (await this.bindControlPlaneListener(transition, tlsState, configManager.getConfigurationIncarnation())) {
          logger.error('DaemonServer: the new control-plane binding could not be bound; still serving on the previous address', {
            wanted, serving: `${this.host}:${this.boundPort}`, error: reason,
          });
          this.publishServerState(this.deps.isEnabled());
          this.deps.getTransportEventsHelper().emitTransportConnected();
          return;
        }
      } catch (restoreError) {
        logger.error('DaemonServer: the previous control-plane address could not be bound again', { error: summarizeError(restoreError) });
      }
      if (this.listenerTransition !== transition || this.deps.isTornDown() || this.restartCycle.closed) return;
    }
    this.tlsStateValue = null;
    this.restartCycle.setDown(true);
    logger.error('DaemonServer: no control-plane listener is bound after a binding change; correct controlPlane.host/port/hostMode to rebind', {
      wanted, error: reason,
    });
    this.publishServerState(this.deps.isEnabled());
    this.deps.getTransportEventsHelper().emitTransportTerminalFailure(`control-plane listener could not bind ${wanted}: ${reason}`);
  }

  /**
   * A public address is configured for this daemon (a tunnel or reverse proxy
   * publishes it). A same-machine proxy can rewrite Host and add no forwarding
   * header, so then no loopback request is taken as the owner's own machine:
   * the apps there pair like any other device. `web.publicBaseUrl` holding the
   * daemon's own derived origin (which the daemon and the apps store for links)
   * publishes nothing. Three in-memory config reads, only for a direct loopback
   * request; the web URL's verdict is computed once per value and listener.
   */
  private publishedElsewhere(): boolean {
    const { configManager } = this.deps.runtime;
    const named = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
    if (named(configManager.get('controlPlane.publicBaseUrl')) || named(configManager.get('cloudflare.daemonHostname'))) return true;
    const web = configManager.get('web.publicBaseUrl');
    return named(web) && !this.webUrlIsOwnOrigin(web);
  }

  private webUrlIsOwnOrigin(value: string): boolean {
    const bound = { host: this.boundHost, port: this.boundPort, scheme: this.boundScheme };
    const key = `${value}\u0000${bound.scheme}://${bound.host}:${bound.port}`;
    if (this.ownWebUrlVerdict?.key === key) return this.ownWebUrlVerdict.own;
    const verdict = publicBaseUrlIsOwnOrigin(this.deps.runtime.configManager, bound);
    if (verdict.settled) this.ownWebUrlVerdict = { key, own: verdict.own };
    return verdict.own;
  }
}
