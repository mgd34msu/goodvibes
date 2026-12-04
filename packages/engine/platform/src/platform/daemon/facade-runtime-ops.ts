import { join } from 'node:path';
import { signInActorId } from '../pairing/principal-ids.js';
import { readCompanionTokenValue, replaceCompanionToken } from '../pairing/companion-token.js';
import { channelProfileForSession, withChannelExecutionMode } from '../channel-profiles/install-inbound-intake.js';
import { applyChannelProfileToSpawn } from '../channel-profiles/intake.js';
import { isChannelSurfaceKind } from '../../events/surfaces.js';
import { channelTurnScope, withTurnSurfaceId } from '../security/turn-boundary.js';
import { withInputParty, type TurnInputParty } from '../security/turn-input-party.js';
import { logger } from '../utils/logger.js';
import { summarizeError } from '../utils/error-display.js';
import { ModelReferenceError } from '../providers/model-id-resolution.js';
import { AgentSpawnInputError } from '../tools/agent/model-routing.js';
import type { AgentManager, AgentRecord } from '../tools/agent/index.js';
import type { ChannelSurface } from '../channels/index.js';
import { RelayCodeStore } from '../relay/relay-codes.js';
import type { RelayReachability } from '../relay/reachability.js';
import { isSurfaceFeatureGateEnabled } from '../runtime/feature-flags/index.js';
import type { AgentTaskAdapter } from '../runtime/tasks/adapters/agent-adapter.js';
import { applyAssignedChannelProfile, assignedChannelProfile, spawnModelOpen } from './channel-profile-assignment.js';
import type { ControlPlaneWebSocketData, DaemonControlPlaneHelper } from './control-plane.js';
import { handleInteractiveApprovalAction } from './facade-approval-action.js';
import type { ResolvedDaemonFacadeRuntime } from './facade-types.js';
import { jsonErrorResponse } from './http/error-response.js';
import type { DaemonHttpRouter } from './http/router.js';
import type { ServiceCommandRunner } from './service-handover.js';
import { isSurfaceDeliveryEnabled } from './surface-policy.js';
import type { DaemonConfig } from './types.js';
import type { DaemonWorkAdmission } from './work-admission.js';

/**
 * The facade's configuration plus what a composing host that owns the whole
 * process may lend it. `onIncompleteHandover` ends that process with a failure
 * status once a handover stopped this runtime and then could not complete.
 */
export type DaemonServerConfig = DaemonConfig & {
  readonly onIncompleteHandover?: (() => void) | undefined;
  /** Runs the service-manager commands of an update, rollback or promotion handover. Tests inject it; the real `systemctl` otherwise. */
  readonly serviceCommandRunner?: ServiceCommandRunner | undefined;
};

export interface UpgradeCapableServer {
  upgrade(req: Request, options?: { data?: unknown }): boolean;
  timeout?(req: Request, seconds: number): void;
  requestIP?(req: Request): { readonly address: string; readonly port?: number } | null;
}

export type JsonBody = Record<string, unknown>;

/** One connected control-plane websocket, as the listener and helper delegators see it. */
export interface ControlPlaneWebSocketPeer {
  data: ControlPlaneWebSocketData;
  send(message: string): void;
}

export type SurfaceDeliverySurface =
  | 'slack'
  | 'discord'
  | 'ntfy'
  | 'webhook'
  | 'homeassistant'
  | 'telegram'
  | 'google-chat'
  | 'signal'
  | 'whatsapp'
  | 'telephony'
  | 'imessage'
  | 'msteams'
  | 'bluebubbles'
  | 'mattermost'
  | 'matrix';

/** The client address of a request this daemon makes to itself in process: its own machine. */
export const IN_PROCESS_CLIENT_ADDRESS = '127.0.0.1';

export interface DaemonFacadeRuntimeOpsDeps {
  readonly config: DaemonServerConfig;
  readonly runtime: ResolvedDaemonFacadeRuntime;
  readonly getAuthToken: () => string | null;
  readonly setAuthToken: (token: string | null) => void;
  readonly getWorkAdmission: () => DaemonWorkAdmission;
  readonly getHttpRouter: () => DaemonHttpRouter;
  readonly getControlPlaneHelper: () => DaemonControlPlaneHelper;
  readonly getRelayReachability: () => RelayReachability | null;
}

/**
 * Per-request and per-agent runtime operations owned by the daemon facade:
 * agent spawning with channel profile/project scoping, runtime task syncing,
 * interactive approval actions, surface delivery gating, shared operator-token
 * custody, and relay pairing code custody.
 */
export class DaemonFacadeRuntimeOps {
  private unbindSharedToken: (() => void) | null = null;
  /** One relay code per device paired through the relay, listed and revoked like a device token (relay/relay-codes.ts). */
  private relayCodeStore: RelayCodeStore | null = null;
  private stopRelayRevocationWatch: (() => void) | null = null;
  private agentTaskAdapter: AgentTaskAdapter | null = null;

  constructor(private readonly deps: DaemonFacadeRuntimeOpsDeps) {}

  attachAgentTaskAdapter(adapter: AgentTaskAdapter): void {
    this.agentTaskAdapter = adapter;
  }

  get relayCodes(): RelayCodeStore {
    if (this.relayCodeStore) return this.relayCodeStore;
    const store = new RelayCodeStore(
      join(this.deps.runtime.configManager.getControlPlaneConfigDir(), 'relay-codes.json'),
      { authority: this.deps.runtime.runtimeServices.authorityRecord },
    );
    // A relay code revoked on the authority record (itself, or with the device it
    // was issued to, here or on another machine of the group) ends the relay
    // connections presenting it at once, as a local revoke does.
    this.stopRelayRevocationWatch = store.onRecordRevocation(() => {
      void this.deps.getRelayReachability()?.closeConnectionsPresenting?.((code) => !store.holds(code), 'relay-code-revoked')
        .catch((error: unknown) => logger.warn('DaemonServer: relay connections of a revoked code could not be closed', { error: summarizeError(error) }));
    });
    return this.relayCodeStore = store;
  }

  disposeRelayCodes(): void {
    this.stopRelayRevocationWatch?.();
    this.stopRelayRevocationWatch = null;
    this.relayCodeStore = null;
  }

  /**
   * Bind this daemon's shared token to the pairing store, so revoking it
   * replaces the value in `<daemon home>/operator-tokens.json`, which the apps
   * on this machine read, and here. Without a daemon home, or with a token the
   * process environment set (it differs from the stored one), nothing can be
   * replaced and a revocation refuses the shared token outright.
   */
  bindSharedTokenCustody(): void {
    const daemonHomeDir = this.deps.config.daemonHomeDir;
    if (this.unbindSharedToken || !daemonHomeDir) return;
    this.unbindSharedToken = this.deps.runtime.runtimeServices.pairingTokens.bindSharedTokenCustody({
      current: () => this.deps.getAuthToken(),
      replacementRefusal: () => {
        let stored: string | null;
        try { stored = readCompanionTokenValue(daemonHomeDir); }
        catch (error) { return `the stored operator token could not be read (${summarizeError(error)})`; }
        const current = this.deps.getAuthToken();
        return current !== null && stored === current ? null
          : 'this daemon serves a token set by GOODVIBES_DAEMON_TOKEN, not the one stored in its operator-tokens.json; change that variable and restart the daemon instead';
      },
      replace: (commit) => {
        const replaced = replaceCompanionToken({ daemonHomeDir }, commit);
        this.deps.setAuthToken(replaced.token);
      },
    });
  }

  unbindSharedTokenCustody(): void {
    this.unbindSharedToken?.();
    this.unbindSharedToken = null;
  }

  async startSessionAgent(input: {
    readonly sessionId: string;
    readonly task: string;
    readonly workingDirectory?: string | undefined;
    readonly inputParty?: TurnInputParty | undefined;
  }): Promise<AgentRecord> {
    await this.deps.runtime.runtimeServices.providerRegistry.ready();
    const refusal = this.deps.getWorkAdmission().refusal();
    if (refusal) throw new Error(refusal.error);
    const party: TurnInputParty = input.inputParty ?? { party: 'other', who: 'a session whose connection named no party' };
    return withInputParty(party, () => this.deps.runtime.agentManager.spawn({
      mode: 'spawn',
      task: input.task,
      sessionId: input.sessionId,
      outsideContract: true,
      replyStyle: 'conversational',
      ...(input.workingDirectory !== undefined ? { workingDirectory: input.workingDirectory } : {}),
    }));
  }

  async handleApprovalAction(
    approvalId: string,
    action: 'claim' | 'approve' | 'deny' | 'cancel',
    req: Request,
    /** Who pressed the button, when it came from a chat surface whose signature the daemon already verified. */
    interaction?: { readonly surface: string; readonly userId: string } | undefined,
  ): Promise<Response> {
    const httpRouter = this.deps.getHttpRouter();
    const controlPlaneHelper = this.deps.getControlPlaneHelper();
    return handleInteractiveApprovalAction({
      broker: this.deps.runtime.approvalBroker,
      channelPolicy: this.deps.runtime.channelPolicy,
      interaction,
      parseBody: (request) => httpRouter.parseOptionalJsonBody(request),
      actor: (request) => {
        if (interaction) return `${interaction.surface}:${interaction.userId}`;
        // A sign-in named like this machine's token is recorded as `user:<name>`, never as the token.
        const name = controlPlaneHelper.requireAuthenticatedSession(request)?.username;
        return name !== undefined ? signInActorId(name) : this.deps.getAuthToken() ? 'shared-token' : 'operator';
      },
      surface: () => interaction?.surface ?? 'web',
      record: (request, path, response) => httpRouter.recordApiResponse(request, path, response, 'web'),
    }, approvalId, action, req);
  }

  trySpawnAgent(
    input: Parameters<AgentManager['spawn']>[0],
    logLabel = 'DaemonServer',
    sessionId?: string,
  ): AgentRecord | Response {
    // Every agent the daemon starts for a request, a channel message, agreed work or a follow-up starts here:
    // while it takes no new work (a self-update's restart) the start is refused, and the channel paths keep the message.
    const closed = this.deps.getWorkAdmission().refusalResponse();
    if (closed) return closed;
    try {
      const copied = Array.isArray((input as { tools?: readonly string[] }).tools)
        ? {
            ...input,
            tools: [...((input as { tools?: readonly string[] }).tools ?? [])],
          }
        : input;
      const { sessionBroker, channelPolicy, agentManager, runtimeServices } = this.deps.runtime;
      // Work started for a third-party channel message runs under that channel's surface authority; local sessions keep the owner's.
      const session = sessionId === undefined ? null : sessionBroker.getSession(sessionId);
      const triggerSurface = session?.surfaceKinds.find(isChannelSurfaceKind);
      // The channel's bound model fills the gap when the caller chose none, then the profile
      // channels.routing.assign gave the channel fills what is still open.
      const channelProfiled = triggerSurface && session
        ? applyChannelProfileToSpawn(copied, channelProfileForSession(sessionBroker, session))
        : copied;
      const profiled = triggerSurface && session && spawnModelOpen(channelProfiled)
        ? applyAssignedChannelProfile(channelProfiled, assignedChannelProfile({
          resolveProfileId: this.deps.config.resolveChannelProfileId,
          profiles: runtimeServices.profileManager,
        }, session))
        : channelProfiled;
      // An agent started for a session belongs to it: that session's listings and reports carry it.
      const owned = sessionId !== undefined && profiled.sessionId === undefined ? { ...profiled, sessionId } : profiled;
      // A channel's conversation works in the channel's project ("Project for this channel"); with none it stays in the
      // daemon's own folder, where a write or a command is refused naming that control (channels/channel-project.ts).
      const channelProject = triggerSurface ? channelPolicy.getPolicy(triggerSurface as ChannelSurface).project : undefined;
      // Any other session that belongs to a project works there (a session a paired device or a member made in a project
      // the owner gave it, checked when it was made), never in the daemon's own folder.
      const sessionProject = !triggerSurface && session && session.project && session.project !== 'unknown' ? session.project : undefined;
      const placedIn = channelProject ?? sessionProject;
      const spawnInput = placedIn && owned.workingDirectory === undefined ? { ...owned, workingDirectory: placedIn } : owned;
      // A guest's turn in scope stays the guest's (its actor), so the agent never runs with the channel's own authority.
      const scope = channelTurnScope(triggerSurface);
      // The spawn turn names its channel conversation, so whose input it is can be read from it (the owner's own
      // conversation, theirs alone, is theirs; any other stays someone else's).
      const record = withTurnSurfaceId(
        scope.surface,
        () => withChannelExecutionMode(sessionBroker, sessionId, () => agentManager.spawn(spawnInput)),
        scope.actor,
        triggerSurface !== undefined ? sessionId : undefined,
      );
      this.syncSpawnedAgentTask(record, sessionId);
      // Register the agent with AgentTaskAdapter so bus events can transition its task.
      if (this.agentTaskAdapter) {
        this.agentTaskAdapter.wrapAgent(record.id, record.task, { sessionId: sessionId ?? 'daemon' }, record.id);
      }
      return record;
    } catch (err) {
      const message = summarizeError(err);
      logger.error(`${logLabel}: agent spawn failed`, { error: message });
      // Capacity-reached is backpressure, not a server error, return 429 so
      // Clients can apply the Retry-After hint through their retry policy.
      const isCapacity = typeof message === 'string' && message.includes('capacity reached');
      if (isCapacity) {
        return Response.json(
          {
            code: 'CAPACITY_EXCEEDED',
            error: message,
            category: 'service',
            source: 'runtime',
            recoverable: true,
            hint: 'Wait for the current agent to complete or raise the fleet.maxSize configuration (Maximum fleet size).',
            status: 429,
          },
          { status: 429, headers: { 'Retry-After': '5' } },
        );
      }
      // A model or routing the request named that cannot run is the caller's
      // input: a 400 with its code, which a retry rule does not repeat.
      if (err instanceof ModelReferenceError || err instanceof AgentSpawnInputError) {
        return Response.json(
          { error: err.message, code: err.code, category: 'bad_request', recoverable: false, status: 400 },
          { status: 400 },
        );
      }
      return jsonErrorResponse(err, { status: 500, fallbackMessage: 'Failed to spawn agent' });
    }
  }

  syncSpawnedAgentTask(record: AgentRecord, sessionId?: string): void {
    this.deps.runtime.runtimeDispatch?.syncRuntimeTask({
      id: record.id,
      kind: 'agent',
      title: record.task.length > 80 ? `${record.task.slice(0, 77)}...` : record.task,
      description: record.task,
      status: record.status === 'pending' ? 'queued' : 'running',
      owner: record.id,
      cancellable: true,
      childTaskIds: [],
      queuedAt: record.startedAt,
      startedAt: record.status === 'pending' ? undefined : record.startedAt,
      correlationId: sessionId,
    }, 'daemon.server.agent-spawn');
  }

  syncFinishedAgentTask(record: AgentRecord): void {
    const status = record.status === 'completed'
      ? 'completed'
      : record.status === 'failed'
        ? 'failed'
        : 'cancelled';
    this.deps.runtime.runtimeDispatch?.transitionRuntimeTask(record.id, status, {
      endedAt: record.completedAt ?? Date.now(),
      result: record.fullOutput,
      error: record.error,
    }, 'daemon.server.agent-finish');
  }

  surfaceDeliveryEnabled(surface: SurfaceDeliverySurface): boolean {
    return isSurfaceFeatureGateEnabled(this.deps.runtime.runtimeServices.featureFlags, surface)
      && isSurfaceDeliveryEnabled(this.deps.runtime.configManager, surface);
  }
}
