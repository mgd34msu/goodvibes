import { constantTimeEquals } from '../adapters/helpers.js';
import type { ApprovalBroker, SharedSessionBroker } from '../control-plane/index.js';
import type { ControlPlaneRecentEvent } from '../control-plane/gateway.js';
import type { McpServerConfig } from '../mcp/config.js';
import type { RelayReachability } from '../relay/reachability.js';
import { createAsyncDisposalScope, type AsyncDisposalScope } from '../runtime/async-disposal.js';
import type { RuntimeEventBus } from '../runtime/events/index.js';
import { createJudgmentRuntimeScope, runInJudgmentRuntime } from '../runtime/judgment-runtime-scope.js';
import type { RuntimeServices } from '../runtime/services.js';
import type { TurnInputParty } from '../security/turn-input-party.js';
import type { AgentRecord } from '../tools/agent/index.js';
import { logger } from '../utils/logger.js';
import { prepareDaemonFacadeRuntime, resolveDaemonFacadeRuntime } from './facade-composition.js';
import type { DaemonLifecycleRuntime, NativeHandover } from './facade-lifecycle.js';
import { DaemonListenerController } from './facade-listener.js';
import { DaemonRuntimeController } from './facade-runtime-control.js';
import { DaemonFacadeRuntimeOps, type DaemonServerConfig } from './facade-runtime-ops.js';
import type { DaemonFacadeCollaborators, ResolvedDaemonFacadeRuntime } from './facade-types.js';
import { wireDaemonServerRuntime } from './facade-wiring.js';
import type { LanHttpsState } from './lan-https/listener.js';
import type { DaemonDangerConfig, PendingSurfaceReply } from './types.js';

export type { DaemonServerConfig } from './facade-runtime-ops.js';

/**
 * DaemonServer, HTTP task server. Enabled by default via `daemon.enabled`
 * (loopback-bound), resolved via resolveDaemonEnabled.
 * All routes require Bearer token auth (set via enable()).
 * POST /task   , submit a task; returns agentId.
 * GET  /task/:id, returns agent status.
 * GET  /status , server health check.
 */
export class DaemonServer {
  private enabled = false;
  private authToken: string | null = null;
  private readonly runtime: ResolvedDaemonFacadeRuntime;
  private readonly ops: DaemonFacadeRuntimeOps;
  private readonly listener: DaemonListenerController;
  private readonly runtimeControl: DaemonRuntimeController;
  /** Lifecycle sidecar: clean-shutdown marker, receipts, hourly auto-update. */
  private readonly lifecycle: DaemonLifecycleRuntime | null = null;
  private readonly pendingSurfaceReplies = new Map<string, PendingSurfaceReply>();
  /**
   * This daemon's judgment scope: its composition, start, requests and
   * embedded submissions run inside it, so its readings keep its own judgment
   * port when another daemon runs in the same process.
   */
  private readonly judgmentRuntime = createJudgmentRuntimeScope();

  /** Prepare the actual configured project before creating an owned runtime.
   * Synchronous construction remains available with an already prepared context
   * or a supplied runtimeServices graph. */
  static async create(config: DaemonServerConfig = {}): Promise<DaemonServer> {
    const captured = { ...config };
    await prepareDaemonFacadeRuntime(captured);
    const supplementalOwnership = createAsyncDisposalScope('daemon supplemental knowledge');
    try { return new DaemonServer(captured, supplementalOwnership); }
    catch (error) {
      try { await supplementalOwnership.close(); }
      catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Daemon construction and supplemental cleanup failed'); }
      throw error;
    }
  }

  constructor(
    config: DaemonServerConfig = {},
    supplementalOwnership: AsyncDisposalScope = createAsyncDisposalScope('daemon supplemental knowledge'),
  ) {
    try {
      const resolved = runInJudgmentRuntime(
        this.judgmentRuntime,
        () => resolveDaemonFacadeRuntime(config, supplementalOwnership, () => this.authToken),
      );
      this.runtime = resolved;

      let collaborators!: DaemonFacadeCollaborators;
      let lifecycle: DaemonLifecycleRuntime | null = null;
      let runtimeControl: DaemonRuntimeController | null = null;

      this.ops = new DaemonFacadeRuntimeOps({
        config,
        runtime: resolved,
        getAuthToken: () => this.authToken,
        setAuthToken: (token) => { this.authToken = token; },
        getWorkAdmission: () => collaborators.workAdmission,
        getHttpRouter: () => collaborators.httpRouter,
        getControlPlaneHelper: () => collaborators.controlPlaneHelper,
        getRelayReachability: () => runtimeControl?.getRelayReachability() ?? null,
      });

      this.listener = new DaemonListenerController({
        runtime: resolved,
        judgmentRuntime: this.judgmentRuntime,
        isEnabled: () => this.enabled,
        isTornDown: () => runtimeControl?.isTornDown ?? false,
        getSurfaceDeliveryHelper: () => collaborators.surfaceDeliveryHelper,
        getTransportEventsHelper: () => collaborators.transportEventsHelper,
        getControlPlaneHelper: () => collaborators.controlPlaneHelper,
        handleRequest: (req) => collaborators.httpRouter.handleRequest(req),
        restartToApply: (label) => lifecycle?.restartToApply(label),
      });

      const wired = wireDaemonServerRuntime({
        config,
        runtime: resolved,
        pendingSurfaceReplies: this.pendingSurfaceReplies,
        ops: this.ops,
        lanHttps: this.listener.lanHttps,
        attachSecureAddressGroup: (group) => this.listener.attachSecureAddressGroup(group),
        onCollaboratorsCreated: (created) => { collaborators = created; },
        onLifecycleCreated: (created) => { lifecycle = created; },
        transportBinding: () => this.listener.transportBinding(),
        servingListener: () => this.listener.servingListener(),
        getAuthToken: () => this.authToken,
        getSettingsLifetime: () => this.listener.settingsLifetime,
        trustProxyEnabled: () => this.listener.trustProxyEnabled(),
        tlsState: () => this.listener.tlsState,
        stopForHandover: () => (runtimeControl ? runtimeControl.stopRuntime(true) : Promise.resolve()),
        handleInProcessRequest: (req) => collaborators.httpRouter.handleRequest(req),
        getRelayReachability: () => runtimeControl?.getRelayReachability() ?? null,
        peekDaemonReceipts: (owner) => this.peekDaemonReceipts(owner),
        acknowledgeDaemonReceipts: (ids, owner) => this.acknowledgeDaemonReceipts(ids, owner),
      });
      this.lifecycle = wired.lifecycle;

      runtimeControl = new DaemonRuntimeController({
        config,
        runtime: resolved,
        collaborators: wired.collaborators,
        channelHealth: wired.channelHealth,
        clusterCoordinator: wired.clusterCoordinator,
        lifecycle: wired.lifecycle,
        listener: this.listener,
        ops: this.ops,
        judgmentRuntime: this.judgmentRuntime,
        isEnabled: () => this.enabled,
        getAuthToken: () => this.authToken,
        agentTaskAdapterUnsub: wired.agentTaskAdapterUnsub,
        processTaskAdapterUnsub: wired.processTaskAdapterUnsub,
      });
      this.runtimeControl = runtimeControl;
    } catch (error) {
      supplementalOwnership.dispose();
      throw error;
    }
  }

  listRecentControlPlaneEvents(limit = 100): readonly ControlPlaneRecentEvent[] {
    return this.runtime.controlPlaneGateway.listRecentEvents(limit);
  }

  /**
   * Enable the daemon. Caller passes the resolved enable decision (from
   * resolveDaemonEnabled). The token authenticates all requests. Returns false
   * if the passed-in flag forbids it.
   */
  enable(dangerConfig: DaemonDangerConfig, token?: string): boolean {
    if (!dangerConfig.daemon) {
      logger.info('DaemonServer.enable: daemon disabled by config (daemon.enabled=false), not enabling');
      return false;
    }
    this.listener.refreshSettingsLifetimeOnEnable(this.runtimeControl.isTornDown);
    this.enabled = true;
    this.authToken = token ?? null;
    this.listener.publishServerState(true);
    return true;
  }

  /**
   * Whether `token` is the operator token this daemon serves now (after a
   * revocation, its replacement). Compared in constant time. The webhook
   * listener asks it only to word a refusal: the listener never accepts it.
   */
  servesOperatorToken(token: string): boolean {
    return this.authToken !== null && token !== '' && constantTimeEquals(this.authToken, token);
  }

  /** Bound TCP port after {@link DaemonServer.start} (resolves a `port: 0` request to the real port). */
  get boundPort(): number {
    return this.listener.boundPort;
  }

  /** The host the daemon is bound to. */
  get boundHost(): string {
    return this.listener.boundHost;
  }

  /** Protocol of the actual local listener; proxy presentation is not local TLS. */
  get boundScheme(): 'http' | 'https' {
    return this.listener.boundScheme;
  }

  /** The daemon's shared approval broker, the SAME broker the HTTP approvals routes resolve through. Exposed so embedders and boot-factory proof tests can seed/inspect approvals (bridge an external UI, or prove per-hunk approve/deny over the live wire). */
  get approvals(): ApprovalBroker {
    return this.runtime.approvalBroker;
  }

  /** The daemon's canonical single-writer memory registry, the SAME store the HTTP memory routes serve. Exposed so embedders and boot-factory proof tests can read back a wire write as a direct canonical-store read. */
  get memory(): RuntimeServices['memoryRegistry'] {
    return this.runtime.runtimeServices.memoryRegistry;
  }

  /** The daemon's trigger-family supervisor, the same instance the fleet registry and the supervision tick use. */
  get triggers(): RuntimeServices['triggerManager'] | undefined {
    return this.runtime.runtimeServices.triggerManager;
  }

  /** The daemon's runtime event bus, the SAME bus every service emits on. Exposed so an in-process embedder (see the `/embed` subpath) can subscribe to typed runtime events without going over the wire. */
  get eventBus(): RuntimeEventBus {
    return this.runtime.runtimeBus;
  }

  /** The daemon's shared session broker, the SAME broker the HTTP session routes drive. Exposed so an in-process embedder can submit input to a session directly. */
  get sessions(): SharedSessionBroker {
    return this.runtime.sessionBroker;
  }

  /** The contracts operator surface, the SAME service the contracts.* methods and their REST paths act through. */
  get contracts(): RuntimeServices['contractOperator'] {
    return this.runtime.runtimeServices.contractOperator;
  }

  /**
   * Start the agent that answers one message of a session: one conversational
   * agent outside any contract, working in `workingDirectory` (else the
   * daemon's), with the session's conversation as its task. It starts once the
   * custom providers have loaded, so the model the settings name is known, and
   * is refused while the daemon takes no new work. Exposed so an in-process
   * embedder (the ACP adapter) answers an editor's prompt with that agent's own
   * run: its tool calls, its permission asks and its end, which a contract's
   * owner record does not have.
   */
  async startSessionAgent(input: {
    readonly sessionId: string;
    readonly task: string;
    readonly workingDirectory?: string | undefined;
    /**
     * The party of the ACP connection (or other embedder) that started the session: the owner's own connection makes
     * it the owner's turn; anyone else's, or none named, is someone else's input, whose agent runs reads only
     * (security/turn-input-party.ts; the agent manager keeps the party it was spawned under).
     */
    readonly inputParty?: TurnInputParty | undefined;
  }): Promise<AgentRecord> {
    return this.ops.startSessionAgent(input);
  }

  /**
   * Cancel a running agent by id, the SAME cooperative-plus-abort cancellation
   * the operator kill path uses: it flips the agent to `cancelled` and aborts the
   * agent's in-flight provider call so the turn stops mid-flight rather than
   * running to completion. Returns false for an unknown id. Exposed so an
   * in-process embedder (the ACP adapter) can honor a client `session/cancel` as
   * a real cancellation of the session's active agent.
   */
  cancelAgent(agentId: string): boolean {
    return this.runtime.agentManager.cancel(agentId);
  }

  /**
   * Connect a single MCP server by config into this daemon's live MCP registry,
   * the SAME registry that namespaces tools as `mcp:<name>:<tool>`. Exposed so an
   * in-process embedder (the ACP adapter) can wire the MCP servers a client
   * declared in `session/new` into the session's tool surface. stdio transport
   * only (the registry spawns a process); an error connecting one server is
   * surfaced to the caller.
   */
  async registerMcpServer(config: McpServerConfig): Promise<void> {
    await this.runtime.runtimeServices.mcpRegistry.connectServer(config);
  }

  /**
   * Disconnect a server connected with {@link DaemonServer.registerMcpServer} and drop its
   * config, so its tools leave the tool surface. Exposed so an in-process
   * embedder stops a server once no session that declared it is left. Leaves
   * the name alone when it now holds another config.
   */
  async unregisterMcpServer(config: McpServerConfig): Promise<boolean> {
    return this.runtime.runtimeServices.mcpRegistry.removeServer(config);
  }

  /**
   * The conversation session and the contract an agent works for, from its
   * record (a contract's unit agents carry the session that started the
   * contract). Null for an unknown id. Exposed so an in-process embedder can
   * name which of its sessions an agent's permission ask belongs to.
   */
  agentOwnership(agentId: string): { readonly sessionId: string | undefined; readonly contractId: string | undefined } | null {
    const record = this.runtime.agentManager.getStatus(agentId);
    return record ? { sessionId: record.sessionId, contractId: record.contractId } : null;
  }

  /**
   * Start the daemon. Refuses to start if not explicitly enabled.
   */
  async start(): Promise<void | NativeHandover> {
    return this.runtimeControl.start();
  }

  /** Runs `fn` (and the work it starts) as this daemon's, for judgment readings. */
  inJudgmentRuntime<T>(fn: () => T): T {
    return runInJudgmentRuntime(this.judgmentRuntime, fn);
  }

  /** The composing host calls this after its additional listeners and boot
   * tasks settle. An immediate promotion owns the same awaitable handover as
   * startup rollback; no caller may continue starting work after that result. */
  completeHostStartup(): void | NativeHandover {
    return this.runtimeControl.completeHostStartup();
  }

  /** What the LAN https listener is doing, for `webui https status` and the pairing posture. */
  lanHttpsState(): LanHttpsState {
    return this.listener.lanHttpsState();
  }

  /**
   * Permanently fence config restart and native startup admission. Cancelled
   * native reservations remain owned through waitForRestart(). Hosts call this
   * synchronously before draining consumers, then await and stop resources.
   */
  fenceRestartAdmission(): void {
    this.runtimeControl.fenceRestartAdmission();
  }

  /**
   * Wait for admitted startup, rollback and config-driven restart work.
   * Failed startup remains fail-fast; owners await this barrier before stopping
   * borrowed dependencies. Rejected operations retain fixed diagnostic labels.
   */
  async waitForRestart(): Promise<void> {
    return this.runtimeControl.waitForRestart();
  }

  async stop(): Promise<void> {
    return this.runtimeControl.stop();
  }

  /** Undelivered receipts for a `?receipts=peek` read; nothing is marked delivered. Owner-only receipts reach an owner-class reader only. */
  peekDaemonReceipts(owner: boolean): readonly { id: string; text: string; at: number }[] {
    return this.lifecycle?.peekReceipts(owner) ?? [];
  }

  /** Marks the receipts a `?receipts=ack` reader says it received as delivered; a non-owner cannot take an owner-only one. */
  acknowledgeDaemonReceipts(ids: readonly string[], owner: boolean): void {
    this.lifecycle?.acknowledgeReceipts(ids, owner);
  }

  /**
   * Returns true if the server is currently running.
   */
  get isRunning(): boolean {
    return this.listener.isRunning;
  }

  /** The relay reachability controller (null until start). Exposed for surfaces. */
  getRelayReachability(): RelayReachability | null {
    return this.runtimeControl.getRelayReachability();
  }
}
