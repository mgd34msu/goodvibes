import {
  GoodVibesClient,
  MultiEnvironmentConnectionPool,
  createMobileClientOptions,
  encodeRelayPairingPayload,
  parseRelayPairingPayload,
  redeemPairingCodeOverRelay,
  type ClientRelaySocket,
  type ClientRoute,
  type GoodVibesClientOptions,
  type MobilePlatformAdapter,
  type MobilePushRegistration,
  type MobilePushRegistrationResult,
  type ParsedRelayPairingPayload,
  type RelayTunnelConnection,
  type RelayTunnelDialer,
  type RelayedPairingRedeemResult,
} from '@goodvibes/client-runtime';
import type { EventEnvelope } from '@goodvibes/contracts';
import {
  applyEventToLiveActivity,
  formatLiveActivityState,
  type LiveActivityTurnState,
} from './phone-node-bridge.ts';
import { registerMobilePushToken } from './push-bridge.ts';
import { MobileCredentialVault, type MobileCredentialRecord } from './secure-store.ts';

export type LiveActivityListener = (activity: LiveActivityTurnState) => void;

export interface MobileColdPairOptions {
  readonly environmentId: string;
  readonly pairing: ParsedRelayPairingPayload | string;
  readonly pairCode: string;
  readonly deviceName: string;
  readonly principalId?: string | undefined;
  readonly requireBiometric?: boolean | undefined;
  readonly allowInsecureWs?: boolean | undefined;
  readonly timeoutMs?: number | undefined;
  readonly dialer?: RelayTunnelDialer | undefined;
  readonly socketFactory?: ((url: string, signal?: AbortSignal) => Promise<ClientRelaySocket>) | undefined;
  readonly keepTunnelOpen?: boolean | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface MobileColdPairResult {
  readonly credential: MobileCredentialRecord;
  readonly client: GoodVibesClient;
  readonly pairing: ParsedRelayPairingPayload;
  readonly redeemResult: RelayedPairingRedeemResult;
  readonly tunnel?: RelayTunnelConnection | undefined;
}

export interface MobileResumeOptions {
  readonly environmentId: string;
  readonly directRoutes?: readonly ClientRoute[] | undefined;
  readonly requireBiometric?: boolean | undefined;
  readonly allowInsecureWs?: boolean | undefined;
  readonly dialer?: RelayTunnelDialer | undefined;
  readonly socketFactory?: ((url: string, signal?: AbortSignal) => Promise<ClientRelaySocket>) | undefined;
  readonly connect?: boolean | undefined;
}

export interface MobileSessionClientOptions {
  readonly adapter: MobilePlatformAdapter;
  readonly defaultClientOptions?: Omit<
    GoodVibesClientOptions,
    'environmentId' | 'routes' | 'routeSelector' | 'wsUrl' | 'httpBaseUrl'
  > | undefined;
  readonly requireBiometric?: boolean | undefined;
  readonly onLiveActivityUpdate?: LiveActivityListener | undefined;
  readonly nowFn?: (() => number) | undefined;
}

/**
 * Coordinates mobile cold-pairing over E2EE relay, Keychain/Keystore resume,
 * multi-environment connection pooling, push registration, and Live Activity updates.
 */
export class MobileSessionClient {
  readonly adapter: MobilePlatformAdapter;
  readonly vault: MobileCredentialVault;
  readonly pool: MultiEnvironmentConnectionPool;

  private static readonly MAX_LIVE_ACTIVITIES = 128;

  private readonly nowFn: () => number;
  private readonly liveActivityListeners = new Set<LiveActivityListener>();
  private readonly liveActivities = new Map<string, LiveActivityTurnState>();
  private readonly eventUnsubs = new Map<string, () => void>();

  constructor(options: MobileSessionClientOptions) {
    this.adapter = options.adapter;
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.vault = new MobileCredentialVault(options.adapter.secureStorage, {
      requireBiometric: options.requireBiometric ?? false,
    });
    const baseClientOpts = createMobileClientOptions(options.adapter, {
      stateFlushMode: 'microtask',
      ...(options.defaultClientOptions ?? {}),
    });
    this.pool = new MultiEnvironmentConnectionPool({
      defaultClientOptions: baseClientOpts,
    });
    if (options.onLiveActivityUpdate) {
      this.liveActivityListeners.add(options.onLiveActivityUpdate);
    }
  }

  subscribeLiveActivities(listener: LiveActivityListener): () => void {
    this.liveActivityListeners.add(listener);
    return () => {
      this.liveActivityListeners.delete(listener);
    };
  }

  private static liveActivityKey(environmentId: string, sessionId: string): string {
    return `${environmentId}:${sessionId}`;
  }

  getLiveActivity(sessionId: string, environmentId?: string): LiveActivityTurnState | undefined {
    if (environmentId !== undefined) {
      return this.liveActivities.get(MobileSessionClient.liveActivityKey(environmentId, sessionId));
    }
    const suffix = `:${sessionId}`;
    let matched: LiveActivityTurnState | undefined;
    for (const [key, val] of this.liveActivities) {
      if (key.endsWith(suffix)) matched = val;
    }
    return matched;
  }

  private setLiveActivityBounded(key: string, value: LiveActivityTurnState): void {
    if (this.liveActivities.has(key)) {
      this.liveActivities.delete(key);
    }
    this.liveActivities.set(key, value);
    while (this.liveActivities.size > MobileSessionClient.MAX_LIVE_ACTIVITIES) {
      const oldestKey = this.liveActivities.keys().next().value;
      if (oldestKey === undefined) break;
      this.liveActivities.delete(oldestKey);
    }
  }

  private trackClientEvents(environmentId: string, client: GoodVibesClient): void {
    const prev = this.eventUnsubs.get(environmentId);
    if (prev) prev();
    const unsub = client.subscribeEvents((envelope) => {
      this.handleEventEnvelope(environmentId, envelope);
    });
    this.eventUnsubs.set(environmentId, unsub);
  }

  private handleEventEnvelope(environmentId: string, envelope: EventEnvelope): void {
    const ev = envelope.event;
    if (ev.type === 'session.deleted') {
      this.liveActivities.delete(MobileSessionClient.liveActivityKey(environmentId, ev.sessionId));
      return;
    }
    const sessionId = ev.type === 'approval.requested' || ev.type === 'approval.resolved'
      ? ev.approval.sessionId
      : 'sessionId' in ev
        ? ev.sessionId
        : undefined;
    if (typeof sessionId !== 'string' || !sessionId) return;

    const activityKey = MobileSessionClient.liveActivityKey(environmentId, sessionId);
    const current = this.liveActivities.get(activityKey) ?? formatLiveActivityState({
      sessionId,
      title: `Session ${sessionId.slice(0, 8)}`,
      status: 'idle',
      nowMs: this.nowFn(),
    });
    const next = applyEventToLiveActivity(current, envelope, this.nowFn);
    if (next === current) return;
    this.setLiveActivityBounded(activityKey, next);
    for (const listener of [...this.liveActivityListeners]) {
      listener(next);
    }
  }

  /**
   * Perform cold pairing over an authenticated E2EE Noise-NK relay tunnel,
   * persist the minted bearer token in Keychain/Keystore, and register the
   * environment in the shared `MultiEnvironmentConnectionPool`.
   */
  async pairOverRelay(options: MobileColdPairOptions): Promise<MobileColdPairResult> {
    const rawPairing = typeof options.pairing === 'string'
      ? options.pairing
      : encodeRelayPairingPayload(options.pairing);
    const parsedPairing = typeof options.pairing === 'string'
      ? await parseRelayPairingPayload(options.pairing, { allowInsecureWs: options.allowInsecureWs })
      : options.pairing;

    const redeemResult = await redeemPairingCodeOverRelay({
      pairing: parsedPairing,
      pairCode: options.pairCode,
      deviceName: options.deviceName,
      principalId: options.principalId,
      allowInsecureWs: options.allowInsecureWs,
      timeoutMs: options.timeoutMs,
      webSocketImpl: this.adapter.webSocketImpl,
      socketFactory: options.socketFactory,
      dialer: options.dialer,
      keepTunnelOpen: options.keepTunnelOpen,
      signal: options.signal,
    });

    const credential: MobileCredentialRecord = {
      environmentId: options.environmentId.trim(),
      deviceId: redeemResult.deviceId,
      deviceName: redeemResult.deviceName,
      token: redeemResult.bearerToken,
      principalId: redeemResult.principalId,
      scopes: redeemResult.scopes,
      relayPairing: rawPairing,
      savedAt: this.nowFn(),
    };

    await this.vault.saveCredential(credential, {
      ...(options.requireBiometric !== undefined ? { requireBiometric: options.requireBiometric } : {}),
    });

    const relayRoute: ClientRoute = {
      kind: 'relay',
      url: parsedPairing.relayUrl,
      relay: {
        rendezvousId: parsedPairing.rendezvousId,
        daemonStaticPub: parsedPairing.daemonStaticPub,
        relayCode: parsedPairing.relayCode,
      },
    };

    const client = this.pool.registerEnvironment({
      environmentId: credential.environmentId,
      label: credential.deviceName,
      routes: [relayRoute],
      token: credential.token,
      powerState: 'online',
      relay: {
        relayUrl: parsedPairing.relayUrl,
        rendezvousId: parsedPairing.rendezvousId,
        daemonStaticPub: parsedPairing.daemonStaticPub,
        relayCode: parsedPairing.relayCode,
        ...(options.dialer ? { dialer: options.dialer } : {}),
        ...(options.socketFactory ? { socketFactory: options.socketFactory } : {}),
      },
    });
    this.trackClientEvents(credential.environmentId, client);

    return {
      credential,
      client,
      pairing: parsedPairing,
      redeemResult,
      ...(redeemResult.tunnel ? { tunnel: redeemResult.tunnel } : {}),
    };
  }

  /**
   * Restore a paired environment from Keychain/Keystore (with optional biometric gate)
   * and register its routes in `MultiEnvironmentConnectionPool`.
   */
  async resumeEnvironment(options: MobileResumeOptions): Promise<GoodVibesClient | null> {
    const credential = await this.vault.loadCredential(options.environmentId, {
      ...(options.requireBiometric !== undefined ? { requireBiometric: options.requireBiometric } : {}),
    });
    if (!credential) return null;

    const routes: ClientRoute[] = [...(options.directRoutes ?? [])];
    let parsedRelay: ParsedRelayPairingPayload | undefined;
    if (credential.relayPairing) {
      parsedRelay = await parseRelayPairingPayload(credential.relayPairing, {
        allowInsecureWs: options.allowInsecureWs,
      });
      routes.push({
        kind: 'relay',
        url: parsedRelay.relayUrl,
        relay: {
          rendezvousId: parsedRelay.rendezvousId,
          daemonStaticPub: parsedRelay.daemonStaticPub,
          relayCode: parsedRelay.relayCode,
        },
      });
    }

    if (routes.length === 0) {
      throw new Error(`No routes available to resume environment "${credential.environmentId}"`);
    }

    const client = this.pool.registerEnvironment({
      environmentId: credential.environmentId,
      label: credential.deviceName,
      routes,
      token: credential.token,
      powerState: 'online',
      ...(parsedRelay
        ? {
            relay: {
              relayUrl: parsedRelay.relayUrl,
              rendezvousId: parsedRelay.rendezvousId,
              daemonStaticPub: parsedRelay.daemonStaticPub,
              relayCode: parsedRelay.relayCode,
              ...(options.dialer ? { dialer: options.dialer } : {}),
              ...(options.socketFactory ? { socketFactory: options.socketFactory } : {}),
            },
          }
        : {}),
    });
    this.trackClientEvents(credential.environmentId, client);

    if (options.connect) {
      await client.connect();
    }
    return client;
  }

  /**
   * Register the device's APNs/FCM token with a connected paired environment.
   */
  async registerPushForEnvironment(
    environmentId: string,
    registration: Omit<MobilePushRegistration, 'deviceId'>,
  ): Promise<MobilePushRegistrationResult> {
    const client = this.pool.getClient(environmentId);
    if (!client) {
      throw new Error(`Environment "${environmentId}" is not active in the mobile session pool`);
    }
    const credential = await this.vault.loadCredential(environmentId);
    if (!credential) {
      throw new Error(`No stored credential found for environment "${environmentId}"`);
    }
    return registerMobilePushToken(client, {
      deviceId: credential.deviceId,
      platform: registration.platform,
      deviceToken: registration.deviceToken,
      ...(registration.topic ? { topic: registration.topic } : {}),
    });
  }

  /**
   * Remove stored credentials and dispose the pooled client for an environment.
   */
  async forgetEnvironment(environmentId: string): Promise<void> {
    const unsub = this.eventUnsubs.get(environmentId);
    if (unsub) {
      unsub();
      this.eventUnsubs.delete(environmentId);
    }
    const prefix = `${environmentId}:`;
    for (const key of [...this.liveActivities.keys()]) {
      if (key.startsWith(prefix)) this.liveActivities.delete(key);
    }
    this.pool.removeEnvironment(environmentId);
    await this.vault.deleteCredential(environmentId);
  }

  dispose(): void {
    for (const unsub of this.eventUnsubs.values()) {
      unsub();
    }
    this.eventUnsubs.clear();
    this.liveActivities.clear();
    this.liveActivityListeners.clear();
    this.pool.dispose();
  }
}
