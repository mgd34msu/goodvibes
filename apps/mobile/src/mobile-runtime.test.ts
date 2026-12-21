import { describe, expect, test } from 'bun:test';
import {
  GoodVibesClient,
  createMobileClientOptions,
  deriveClientRendezvousId,
  getBrowserOrigin,
  hasBrowserWindow,
  relayBase64UrlEncode,
  resolveFetchImpl,
  resolveWebSocketCtor,
  type ClientTunnelRequestInput,
  type ClientTunnelResponse,
  type MobilePlatformAdapter,
  type ParsedRelayPairingPayload,
  type RelayTunnelConnection,
  type RelayTunnelDialer,
} from '@goodvibes/client-runtime';
import type { EventEnvelope } from '@goodvibes/contracts';
import {
  DEFAULT_APNS_TOPIC,
  DEFAULT_DEVICE_GRANTS,
  MobileCredentialVault,
  MobilePhoneNodeBridge,
  MobileSessionClient,
  applyEventToLiveActivity,
  createInMemorySecureStoreBridge,
  createPushTokenRegistrar,
  createSecureStoreAdapter,
  formatLiveActivityState,
  formatMobilePushRegistrationPayload,
  parsePhoneCommandEnvelope,
  registerMobilePushToken,
  unregisterMobilePushToken,
  type MobilePhoneNodeClient,
} from './index.ts';

async function makeStubPairingPayload(seedByte = 4, label?: string): Promise<ParsedRelayPairingPayload> {
  const pub = new Uint8Array(65).fill(seedByte);
  pub[0] = 0x04;
  const rendezvousId = await deriveClientRendezvousId(pub);
  return {
    relayUrl: 'wss://relay.goodvibes.example/v1/relay',
    rendezvousId,
    daemonStaticPub: pub,
    daemonStaticPubBase64Url: relayBase64UrlEncode(pub),
    relayCode: 'RELAY-CODE-1234',
    ...(label !== undefined ? { label } : {}),
  };
}

function makeStubRelayDialer(
  handler: (req: ClientTunnelRequestInput) => ClientTunnelResponse,
): {
  readonly dialer: RelayTunnelDialer;
  readonly requests: ClientTunnelRequestInput[];
  readonly isClosed: () => boolean;
} {
  const requests: ClientTunnelRequestInput[] = [];
  const closeCallbacks = new Set<(error?: Error) => void>();
  let closed = false;

  const dialer: RelayTunnelDialer = {
    async dial(): Promise<RelayTunnelConnection> {
      const conn: RelayTunnelConnection = {
        get isConnected(): boolean {
          return !closed;
        },
        activePipeId: 'pipe_stub_1',
        transcriptHash: null,
        verificationCode: null,
        async ping(ts = Date.now()): Promise<number> {
          return ts;
        },
        async request(req: ClientTunnelRequestInput): Promise<ClientTunnelResponse> {
          requests.push(req);
          return handler(req);
        },
        async cancelRequest(): Promise<void> {},
        async fetch(input: string | URL, init?: RequestInit): Promise<Response> {
          const path = typeof input === 'string' ? input : input.pathname;
          const bodyText = typeof init?.body === 'string' ? init.body : '';
          const resp = handler({
            method: init?.method ?? 'GET',
            path,
            body: new TextEncoder().encode(bodyText),
          });
          return new Response(new Uint8Array(resp.body), { status: resp.status });
        },
        close(): void {
          closed = true;
          for (const cb of [...closeCallbacks]) cb();
        },
        onClose(cb: (error?: Error) => void): () => void {
          closeCallbacks.add(cb);
          return () => { closeCallbacks.delete(cb); };
        },
      };
      return conn;
    },
  };

  return {
    dialer,
    requests,
    isClosed: () => closed,
  };
}

function createTestPlatformAdapter(options?: {
  readonly requireBiometric?: boolean | undefined;
}): {
  readonly adapter: MobilePlatformAdapter;
  readonly secureBridge: ReturnType<typeof createInMemorySecureStoreBridge>;
  readonly pushedRegistrations: Array<{ readonly platform: 'apns' | 'fcm'; readonly deviceToken: string; readonly topic?: string | undefined }>;
} {
  const plainStore = new Map<string, string>();
  const secureBridge = createInMemorySecureStoreBridge({
    isHardwareBacked: true,
    supportsBiometric: true,
  });
  const pushedRegistrations: Array<{ readonly platform: 'apns' | 'fcm'; readonly deviceToken: string; readonly topic?: string | undefined }> = [];

  const adapter: MobilePlatformAdapter = {
    storage: {
      get: (key) => plainStore.get(key) ?? null,
      set: (key, val) => { plainStore.set(key, val); },
      remove: (key) => { plainStore.delete(key); },
    },
    secureStorage: createSecureStoreAdapter(secureBridge, {
      requireBiometric: options?.requireBiometric ?? false,
    }),
    createWebSocket: (url) => {
      throw new Error(`Unexpected direct WebSocket dial in stub adapter: ${url}`);
    },
    registerPushToken: async (reg) => {
      pushedRegistrations.push({
        platform: reg.platform,
        deviceToken: reg.deviceToken,
        ...(reg.topic ? { topic: reg.topic } : {}),
      });
      return {
        ok: true,
        platform: reg.platform,
        deviceToken: reg.deviceToken,
        ...(reg.topic ? { topic: reg.topic } : {}),
        registeredAt: 1_700_000_000_000,
      };
    },
    fetchImpl: Object.assign(
      async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
      { preconnect: () => {} },
    ),
  };

  return { adapter, secureBridge, pushedRegistrations };
}

function makeEnvelope(seq: number, event: EventEnvelope['event']): EventEnvelope {
  return {
    seq,
    eventId: `evt_${seq}`,
    ts: 1_700_000_000_000 + seq * 1_000,
    event,
  };
}

describe('DOM-free client-runtime hygiene', () => {
  test('treats React Native globalThis.window alias (no location.origin) as non-browser', () => {
    const g = globalThis as { window?: unknown };
    const prevWindow = g.window;
    try {
      // Simulate React Native / Hermes where globalThis.window === globalThis without location.origin
      g.window = { navigator: { product: 'ReactNative' } };
      expect(getBrowserOrigin()).toBeUndefined();
      expect(hasBrowserWindow()).toBe(false);

      // Real browser-like window with string location.origin returns true
      g.window = { location: { origin: 'https://app.goodvibes.example' } };
      expect(getBrowserOrigin()).toBe('https://app.goodvibes.example');
      expect(hasBrowserWindow()).toBe(true);
    } finally {
      if (prevWindow === undefined) delete g.window;
      else g.window = prevWindow;
    }
  });

  test('resolves injectable WebSocket and fetch cleanly when globals are absent', () => {
    const g = globalThis as { WebSocket?: typeof WebSocket; fetch?: typeof fetch };
    const prevWs = g.WebSocket;
    const prevFetch = g.fetch;
    try {
      delete g.WebSocket;
      delete g.fetch;

      expect(() => resolveWebSocketCtor()).toThrow(/WebSocket/);
      expect(() => resolveFetchImpl()).toThrow(/fetch/);

      const stubFetch: typeof fetch = Object.assign(
        async () => new Response('ok', { status: 200 }),
        { preconnect: () => {} },
      );
      expect(resolveFetchImpl(stubFetch)).toBe(stubFetch);

      const { adapter } = createTestPlatformAdapter();
      const opts = createMobileClientOptions({ ...adapter, fetchImpl: stubFetch }, {
        wsUrl: 'wss://daemon.example/ws',
      });
      const client = new GoodVibesClient(opts);
      expect(client.getState().connection).toBe('disconnected');
      client.dispose();
    } finally {
      if (prevWs !== undefined) g.WebSocket = prevWs;
      if (prevFetch !== undefined) g.fetch = prevFetch;
    }
  });
});

describe('MobileCredentialVault & SecureStore custody', () => {
  test('persists, loads with biometric option, indexes, and deletes credentials without leaking tokens in errors', async () => {
    const bridge = createInMemorySecureStoreBridge({
      isHardwareBacked: true,
      supportsBiometric: true,
    });
    const vault = new MobileCredentialVault(createSecureStoreAdapter(bridge), {
      requireBiometric: true,
    });

    await vault.saveCredential({
      environmentId: 'laptop-home',
      deviceId: 'dev_iphone_01',
      deviceName: 'iPhone 16 Pro',
      token: 'gvdev_secret_token_alpha',
      principalId: 'owner-ios',
      scopes: ['read', 'write'],
      savedAt: 1_700_000_000_000,
    });

    expect(await vault.listEnvironmentIds()).toEqual(['laptop-home']);
    const loaded = await vault.loadCredential('laptop-home');
    expect(loaded).not.toBeNull();
    expect(loaded?.deviceId).toBe('dev_iphone_01');
    expect(loaded?.token).toBe('gvdev_secret_token_alpha');
    expect(bridge.lastOptionsByKey.get('gv.cred.v4.laptop-home')?.requireBiometric).toBe(true);

    await vault.deleteCredential('laptop-home');
    expect(await vault.loadCredential('laptop-home')).toBeNull();
    expect(await vault.listEnvironmentIds()).toEqual([]);

    // Malformed payload error never exposes raw content
    bridge.setItem('gv.cred.v4.broken', '{bad-token-gvdev_leak');
    await expect(vault.loadCredential('broken')).rejects.toThrow(/malformed JSON/);
  });
});

describe('Mobile push bridge (APNs / FCM)', () => {
  test('formats APNs and FCM registration payloads and calls remote.registerPush / unregisterPush', async () => {
    const apnsPayload = formatMobilePushRegistrationPayload({
      deviceId: 'dev_ios_1',
      platform: 'apns',
      deviceToken: 'aabbccddeeff0011223344',
    });
    expect(apnsPayload).toEqual({
      deviceId: 'dev_ios_1',
      platform: 'apns',
      deviceToken: 'aabbccddeeff0011223344',
      topic: DEFAULT_APNS_TOPIC,
    });

    const fcmPayload = formatMobilePushRegistrationPayload({
      deviceId: 'dev_android_1',
      platform: 'fcm',
      deviceToken: 'fcm-token-xyz-999',
      topic: 'com.goodvibes.mobile.alerts',
    });
    expect(fcmPayload).toEqual({
      deviceId: 'dev_android_1',
      platform: 'fcm',
      deviceToken: 'fcm-token-xyz-999',
      topic: 'com.goodvibes.mobile.alerts',
    });

    expect(() =>
      formatMobilePushRegistrationPayload({
        deviceId: 'dev_ios_1',
        platform: 'apns',
        deviceToken: 'bad token with spaces',
      }),
    ).toThrow(/whitespace/);

    const calls: Array<{ method: string; params: unknown }> = [];
    const rpcClient = {
      async call<TResult = unknown>(method: string, params?: unknown): Promise<TResult> {
        calls.push({ method, params });
        if (method === 'remote.unregisterPush') {
          return { removed: 1 } as TResult;
        }
        return { ok: true, createdAt: 1_700_000_123_000 } as TResult;
      },
    };

    const res = await registerMobilePushToken(rpcClient, {
      deviceId: 'dev_ios_1',
      platform: 'apns',
      deviceToken: 'deadbeef01',
    });
    expect(res).toEqual({
      ok: true,
      platform: 'apns',
      deviceToken: 'deadbeef01',
      topic: DEFAULT_APNS_TOPIC,
      registeredAt: 1_700_000_123_000,
    });
    expect(calls[0]?.method).toBe('remote.registerPush');

    const registrar = createPushTokenRegistrar(rpcClient, 'dev_android_1');
    const fcmRes = await registrar({
      platform: 'fcm',
      deviceToken: 'fcm_token_abc',
      topic: 'builds',
    });
    expect(fcmRes.ok).toBe(true);
    expect(calls[1]?.params).toEqual({
      deviceId: 'dev_android_1',
      platform: 'fcm',
      deviceToken: 'fcm_token_abc',
      topic: 'builds',
    });

    const unreg = await unregisterMobilePushToken(rpcClient, { deviceId: 'dev_ios_1' });
    expect(unreg).toEqual({ removed: 1 });
    expect(calls[2]?.method).toBe('remote.unregisterPush');
  });
});

describe('MobilePhoneNodeBridge & Live Activity state', () => {
  test('enforces DeviceGrants, deduplicates commands, rejects expired commands, and dispatches phone.commandResult', async () => {
    const listeners = new Set<(env: unknown) => void>();
    const rpcCalls: Array<{ method: string; params: unknown }> = [];
    let now = 1_700_000_000_000;

    const client: MobilePhoneNodeClient = {
      subscribeEvents(fn) {
        listeners.add(fn);
        return () => { listeners.delete(fn); };
      },
      async call<TResult = unknown>(method: string, params?: unknown): Promise<TResult> {
        rpcCalls.push({ method, params });
        return { ok: true } as TResult;
      },
    };

    const bridge = new MobilePhoneNodeBridge({
      deviceId: 'dev_phone_42',
      initialGrants: {
        location: 'allow',
        camera: 'deny',
        clipboard: 'ask',
      },
      nowFn: () => now,
      capabilities: {
        getLocation: async () => ({ latitude: 37.7749, longitude: -122.4194 }),
        readClipboard: async () => 'clipboard-secret',
        captureCamera: async () => ({ width: 100, height: 100 }),
      },
      confirmAsk: async () => false,
    });

    expect(DEFAULT_DEVICE_GRANTS.camera).toBe('ask');
    expect(bridge.getGrants().location).toBe('allow');
    expect(bridge.getGrants().camera).toBe('deny');

    const detach = bridge.attach(client);

    // Allowed command succeeds
    const locEvent = parsePhoneCommandEnvelope({
      event: 'phone.command',
      commandId: 'phcmd_loc_1',
      deviceId: 'dev_phone_42',
      command: 'location.get',
      expiresAtMs: now + 5_000,
    });
    expect(locEvent).not.toBeNull();
    const locRes = await bridge.executeCommand(locEvent!);
    expect(locRes?.ok).toBe(true);
    expect(locRes?.output).toEqual({ latitude: 37.7749, longitude: -122.4194 });

    // Duplicate command is suppressed
    expect(await bridge.executeCommand(locEvent!)).toBeNull();

    // Denied capability fails closed
    const camRes = await bridge.executeCommand({
      eventType: 'phone.command',
      commandId: 'phcmd_cam_1',
      deviceId: 'dev_phone_42',
      command: 'camera.capture',
      capability: 'camera',
    });
    expect(camRes?.ok).toBe(false);
    expect(camRes?.error).toMatch(/denied/i);

    // Ask capability denied when confirmAsk returns false
    const clipRes = await bridge.executeCommand({
      eventType: 'phone.command',
      commandId: 'phcmd_clip_1',
      deviceId: 'dev_phone_42',
      command: 'clipboard.read',
      capability: 'clipboard',
    });
    expect(clipRes?.ok).toBe(false);
    expect(clipRes?.error).toMatch(/declined/i);

    // Expired command fails without calling handler
    now += 10_000;
    const expRes = await bridge.executeCommand({
      eventType: 'phone.command',
      commandId: 'phcmd_exp_1',
      deviceId: 'dev_phone_42',
      command: 'location.get',
      capability: 'location',
      expiresAtMs: now - 1,
    });
    expect(expRes?.ok).toBe(false);
    expect(expRes?.error).toMatch(/expired/i);

    // Live envelope dispatch reports phone.commandResult via client.call
    const customEnvelope = {
      seq: 1,
      ts: now,
      domain: 'system',
      event: {
        type: 'phone.command',
        commandId: 'phcmd_live_1',
        deviceId: 'dev_phone_42',
        command: 'location.get',
      },
    };
    for (const fn of listeners) fn(customEnvelope);
    await Promise.resolve();
    await Promise.resolve();
    const pendingDrainCalls = rpcCalls.filter((c) => c.method === 'phone.pendingCommands');
    expect(pendingDrainCalls).toEqual([{ method: 'phone.pendingCommands', params: { deviceId: 'dev_phone_42' } }]);
    const resultCalls = rpcCalls.filter((c) => c.method === 'phone.commandResult');
    expect(resultCalls.length).toBe(1);
    expect(resultCalls[0]?.params).toEqual({
      commandId: 'phcmd_live_1',
      deviceId: 'dev_phone_42',
      ok: true,
      output: { latitude: 37.7749, longitude: -122.4194 },
    });

    detach();
  });

  test('drainPending and attach automatically drain queued phone.pendingCommands, deduplicate live events, enforce grants/expiry, and report phone.commandResult', async () => {
    const listeners = new Set<(env: unknown) => void>();
    const rpcCalls: Array<{ method: string; params: unknown }> = [];
    let locationCalls = 0;
    let cameraCalls = 0;
    const now = 1_700_000_050_000;

    const queuedCommands: readonly Record<string, unknown>[] = [
      {
        event: 'phone.command',
        commandId: 'phcmd_q_allow',
        deviceId: 'dev_mobile_drain',
        command: 'location.get',
        expiresAtMs: now + 30_000,
      },
      {
        event: 'phone.command',
        commandId: 'phcmd_q_deny',
        deviceId: 'dev_mobile_drain',
        command: 'camera.capture',
        expiresAtMs: now + 30_000,
      },
      {
        event: 'phone.command',
        commandId: 'phcmd_q_expired',
        deviceId: 'dev_mobile_drain',
        command: 'location.get',
        expiresAtMs: now - 1_000,
      },
      {
        event: 'phone.command',
        commandId: 'phcmd_q_other_device',
        deviceId: 'dev_other_phone',
        command: 'location.get',
        expiresAtMs: now + 30_000,
      },
    ];

    let resolveThirdResult: (() => void) | undefined;
    const thirdResultReported = new Promise<void>((resolve) => {
      resolveThirdResult = resolve;
    });

    const client: MobilePhoneNodeClient = {
      subscribeEvents(fn) {
        listeners.add(fn);
        return () => { listeners.delete(fn); };
      },
      async call<TResult = unknown>(method: string, params?: unknown): Promise<TResult> {
        rpcCalls.push({ method, params });
        if (method === 'phone.pendingCommands') {
          return { commands: queuedCommands } as TResult;
        }
        if (method === 'phone.commandResult' && rpcCalls.filter((c) => c.method === 'phone.commandResult').length >= 3) {
          resolveThirdResult?.();
        }
        return { ok: true } as TResult;
      },
    };

    const bridge = new MobilePhoneNodeBridge({
      deviceId: 'dev_mobile_drain',
      initialGrants: {
        location: 'allow',
        camera: 'deny',
      },
      nowFn: () => now,
      capabilities: {
        getLocation: async () => {
          locationCalls += 1;
          return { latitude: 40.7128, longitude: -74.006 };
        },
        captureCamera: async () => {
          cameraCalls += 1;
          return { ok: true };
        },
      },
    });

    // Attach triggers automatic `phone.pendingCommands` drain
    const detach = bridge.attach(client);
    await thirdResultReported;

    expect(rpcCalls[0]).toEqual({
      method: 'phone.pendingCommands',
      params: { deviceId: 'dev_mobile_drain' },
    });
    expect(locationCalls).toBe(1);
    expect(cameraCalls).toBe(0);

    const results = rpcCalls
      .filter((c) => c.method === 'phone.commandResult')
      .map((c) => c.params as { readonly commandId: string; readonly deviceId?: string; readonly ok: boolean; readonly error?: string; readonly output?: unknown });
    expect(results).toHaveLength(3);
    expect(results[0]).toEqual({
      commandId: 'phcmd_q_allow',
      deviceId: 'dev_mobile_drain',
      ok: true,
      output: { latitude: 40.7128, longitude: -74.006 },
    });
    expect(results[1]?.commandId).toBe('phcmd_q_deny');
    expect(results[1]?.ok).toBe(false);
    expect(results[1]?.error).toMatch(/denied/i);
    expect(results[2]?.commandId).toBe('phcmd_q_expired');
    expect(results[2]?.ok).toBe(false);
    expect(results[2]?.error).toMatch(/expired/i);

    // Live replay of an already-drained commandId is deduplicated
    for (const fn of listeners) {
      fn({
        seq: 99,
        ts: now,
        event: {
          type: 'phone.command',
          commandId: 'phcmd_q_allow',
          deviceId: 'dev_mobile_drain',
          command: 'location.get',
        },
      });
    }
    await Promise.resolve();
    await Promise.resolve();
    expect(locationCalls).toBe(1);
    expect(rpcCalls.filter((c) => c.method === 'phone.commandResult')).toHaveLength(3);

    // Direct drainPending returns 0 when all commands are already deduplicated
    expect(await bridge.drainPending(client)).toBe(0);
    detach();

    // Error resilience: attach never throws synchronously or causes unhandled rejection when phone.pendingCommands fails
    const failingClient: MobilePhoneNodeClient = {
      subscribeEvents: () => () => {},
      call: async () => {
        throw new Error('daemon temporarily offline');
      },
    };
    const detachFailing = bridge.attach(failingClient);
    await Promise.resolve();
    await Promise.resolve();
    detachFailing();
  });

  test('rejects untargeted phone.command/node.dispatch and blocks capability execution on post-confirmAsk expiry or bridge detach', async () => {
    let now = 1_700_000_100_000;
    let cameraCalls = 0;
    let locationCalls = 0;
    const rpcCalls: Array<{ method: string; params: unknown }> = [];
    const listeners = new Set<(env: unknown) => void>();

    // 1. Untargeted commands (missing deviceId) must return null and never invoke capabilities
    const untargetedBridge = new MobilePhoneNodeBridge({
      deviceId: 'dev_mobile_strict',
      initialGrants: { camera: 'allow', location: 'allow' },
      nowFn: () => now,
      capabilities: {
        captureCamera: async () => {
          cameraCalls += 1;
          return { photo: 'ok' };
        },
        getLocation: async () => {
          locationCalls += 1;
          return { latitude: 1, longitude: 2 };
        },
      },
    });
    expect(
      await untargetedBridge.executeCommand({
        eventType: 'phone.command',
        commandId: 'phcmd_untargeted_1',
        command: 'camera.capture',
        capability: 'camera',
      }),
    ).toBeNull();
    expect(
      await untargetedBridge.executeCommand({
        eventType: 'node.dispatch',
        commandId: 'phcmd_untargeted_2',
        command: 'location.get',
        capability: 'location',
      }),
    ).toBeNull();
    expect(cameraCalls).toBe(0);
    expect(locationCalls).toBe(0);

    // 2. Command expiring while confirmAsk is pending fails closed without invoking capability
    let resolveConfirmExpiry: ((approved: boolean) => void) | undefined;
    const expiryBridge = new MobilePhoneNodeBridge({
      deviceId: 'dev_mobile_expiry',
      initialGrants: { location: 'ask' },
      nowFn: () => now,
      confirmAsk: () => new Promise<boolean>((resolve) => {
        resolveConfirmExpiry = resolve;
      }),
      capabilities: {
        getLocation: async () => {
          locationCalls += 1;
          return { latitude: 10, longitude: 20 };
        },
      },
    });
    const expiryPromise = expiryBridge.executeCommand({
      eventType: 'phone.command',
      commandId: 'phcmd_expire_in_ask',
      deviceId: 'dev_mobile_expiry',
      command: 'location.get',
      capability: 'location',
      expiresAtMs: now + 5_000,
    });
    await Promise.resolve();
    now += 10_000;
    resolveConfirmExpiry?.(true);
    const expiryResult = await expiryPromise;
    expect(expiryResult?.ok).toBe(false);
    expect(expiryResult?.error).toMatch(/expired/i);
    expect(locationCalls).toBe(0);

    // 3. Detaching bridge while confirmAsk is pending suppresses BOTH capability invocation AND phone.commandResult RPC
    let resolveConfirmDetach: ((approved: boolean) => void) | undefined;
    const client: MobilePhoneNodeClient = {
      subscribeEvents(fn) {
        listeners.add(fn);
        return () => { listeners.delete(fn); };
      },
      async call<TResult = unknown>(method: string, params?: unknown): Promise<TResult> {
        rpcCalls.push({ method, params });
        return { ok: true } as TResult;
      },
    };
    const detachBridge = new MobilePhoneNodeBridge({
      deviceId: 'dev_mobile_detach',
      initialGrants: { camera: 'ask' },
      nowFn: () => now,
      confirmAsk: () => new Promise<boolean>((resolve) => {
        resolveConfirmDetach = resolve;
      }),
      capabilities: {
        captureCamera: async () => {
          cameraCalls += 1;
          return { photo: 'should-not-run' };
        },
      },
    });
    const detach = detachBridge.attach(client, { drainOnAttach: false });
    for (const fn of listeners) {
      fn({
        seq: 1,
        ts: now,
        event: {
          type: 'phone.command',
          commandId: 'phcmd_detach_in_ask',
          deviceId: 'dev_mobile_detach',
          command: 'camera.capture',
          expiresAtMs: now + 60_000,
        },
      });
    }
    await Promise.resolve();
    detach();
    resolveConfirmDetach?.(true);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(cameraCalls).toBe(0);
    expect(rpcCalls.filter((c) => c.method === 'phone.commandResult')).toHaveLength(0);

    // 4. Grant revoked to 'deny' while confirmAsk is pending fails closed without invoking capability
    let resolveConfirmDeny: ((approved: boolean) => void) | undefined;
    const revokeBridge = new MobilePhoneNodeBridge({
      deviceId: 'dev_mobile_revoke',
      initialGrants: { camera: 'ask' },
      nowFn: () => now,
      confirmAsk: () => new Promise<boolean>((resolve) => {
        resolveConfirmDeny = resolve;
      }),
      capabilities: {
        captureCamera: async () => {
          cameraCalls += 1;
          return { photo: 'should-not-run' };
        },
      },
    });
    const revokePromise = revokeBridge.executeCommand({
      eventType: 'phone.command',
      commandId: 'phcmd_revoke_in_ask',
      deviceId: 'dev_mobile_revoke',
      command: 'camera.capture',
      capability: 'camera',
      expiresAtMs: now + 60_000,
    });
    await Promise.resolve();
    revokeBridge.setGrant('camera', 'deny');
    resolveConfirmDeny?.(true);
    const revokeResult = await revokePromise;
    expect(revokeResult?.ok).toBe(false);
    expect(revokeResult?.error).toMatch(/denied/i);
    expect(cameraCalls).toBe(0);
  });

  test('formats Live Activity turn-progress state across turn and approval lifecycle events', () => {
    let clock = 1_700_000_000_000;
    let activity = formatLiveActivityState({
      sessionId: 'sess_mobile_1',
      title: 'Fix auth bug',
      status: 'idle',
      nowMs: clock,
    });
    expect(activity.statusLabel).toBe('Ready');
    expect(activity.progress).toBe(0);

    clock += 1_000;
    activity = applyEventToLiveActivity(
      activity,
      makeEnvelope(1, {
        type: 'turn.started',
        sessionId: 'sess_mobile_1',
        turnId: 'turn_1',
        userMessageId: 'u_1',
        assistantMessageId: 'a_1',
        driverId: 'native',
      }),
      () => clock,
    );
    expect(activity.status).toBe('running');
    expect(activity.statusLabel).toBe('Working');
    expect(activity.stepLabel).toBe('Thinking');

    clock += 2_000;
    activity = applyEventToLiveActivity(
      activity,
      makeEnvelope(2, {
        type: 'turn.tool_call',
        sessionId: 'sess_mobile_1',
        turnId: 'turn_1',
        tool: {
          callId: 'call_1',
          toolName: 'bash',
          status: 'running',
          label: 'Running tests',
          startedAt: clock,
        },
      }),
      () => clock,
    );
    expect(activity.stepLabel).toBe('Running tests');
    expect(activity.elapsedMs).toBe(2_000);

    clock += 1_500;
    activity = applyEventToLiveActivity(
      activity,
      makeEnvelope(3, {
        type: 'approval.requested',
        approval: {
          id: 'appr_1',
          sessionId: 'sess_mobile_1',
          turnId: 'turn_1',
          callId: 'call_1',
          toolName: 'bash',
          riskClass: 'exec',
          summary: 'Run shell command',
          detail: 'bun test',
          status: 'pending',
          createdAt: clock,
        },
      }),
      () => clock,
    );
    expect(activity.status).toBe('awaiting_approval');
    expect(activity.statusLabel).toBe('Approval Needed');
    expect(activity.pendingApprovalCount).toBe(1);

    clock += 3_000;
    activity = applyEventToLiveActivity(
      activity,
      makeEnvelope(4, {
        type: 'approval.resolved',
        approval: {
          id: 'appr_1',
          sessionId: 'sess_mobile_1',
          turnId: 'turn_1',
          callId: 'call_1',
          toolName: 'bash',
          riskClass: 'exec',
          summary: 'Run shell command',
          detail: 'bun test',
          status: 'approved',
          createdAt: clock - 3_000,
          resolvedAt: clock,
        },
      }),
      () => clock,
    );
    expect(activity.status).toBe('running');
    expect(activity.pendingApprovalCount).toBe(0);

    clock += 2_000;
    activity = applyEventToLiveActivity(
      activity,
      makeEnvelope(5, {
        type: 'turn.completed',
        sessionId: 'sess_mobile_1',
        turnId: 'turn_1',
        assistantMessageId: 'a_1',
        content: 'Done!',
      }),
      () => clock,
    );
    expect(activity.status).toBe('completed');
    expect(activity.statusLabel).toBe('Done');
    expect(activity.progress).toBe(1);
    expect(activity.elapsedMs).toBe(8_500);
  });
});

describe('MobileSessionClient end-to-end cold relay pairing & resume', () => {
  test('pairs cold over relay, saves credential in SecureStore, registers in pool, and forgets cleanly', async () => {
    const { adapter, secureBridge } = createTestPlatformAdapter({ requireBiometric: true });
    const stubDialer = makeStubRelayDialer((req) => {
      expect(req.method).toBe('POST');
      expect(req.path).toBe('/api/pair/redeem');
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: new TextEncoder().encode(
          JSON.stringify({
            ok: true,
            bearerToken: 'gvdev_mobile_minted_01',
            deviceId: 'dev_mobile_01',
            deviceName: 'Pixel 9 Pro',
            principalId: 'owner-android',
            scopes: ['read', 'write'],
          }),
        ),
      };
    });

    const liveUpdates: string[] = [];
    const sessionClient = new MobileSessionClient({
      adapter,
      requireBiometric: true,
      onLiveActivityUpdate: (a) => { liveUpdates.push(`${a.sessionId}:${a.status}`); },
      nowFn: () => 1_700_000_500_000,
    });

    const pairRes = await sessionClient.pairOverRelay({
      environmentId: 'workstation-1',
      pairing: await makeStubPairingPayload(),
      pairCode: '849201',
      deviceName: 'Pixel 9 Pro',
      principalId: 'owner-android',
      dialer: stubDialer.dialer,
    });

    expect(pairRes.credential.deviceId).toBe('dev_mobile_01');
    expect(pairRes.credential.token).toBe('gvdev_mobile_minted_01');
    expect(stubDialer.requests.length).toBe(1);
    expect(stubDialer.isClosed()).toBe(true);
    expect(secureBridge.lastOptionsByKey.get('gv.cred.v4.workstation-1')?.requireBiometric).toBe(true);
    expect(sessionClient.pool.getClient('workstation-1')).toBe(pairRes.client);

    // Resume from vault using direct LAN route without needing relay payload re-entry
    const resumed = await sessionClient.resumeEnvironment({
      environmentId: 'workstation-1',
      directRoutes: [{ kind: 'lan', url: 'ws://192.168.1.10:4878/ws', httpBaseUrl: 'http://192.168.1.10:4878' }],
    });
    expect(resumed).not.toBeNull();
    expect(sessionClient.pool.listEnvironments().length).toBe(1);

    await sessionClient.forgetEnvironment('workstation-1');
    expect(sessionClient.pool.getClient('workstation-1')).toBeNull();
    expect(await sessionClient.vault.loadCredential('workstation-1')).toBeNull();

    sessionClient.dispose();
  });

  test('re-encodes parsed relay pairing for resume without directRoutes, forwards socketFactory, and isolates/prunes liveActivities', async () => {
    const { adapter } = createTestPlatformAdapter();
    const parsedPairing = await makeStubPairingPayload(7, 'Studio Mac');
    const stubDialer = makeStubRelayDialer(() => ({
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: new TextEncoder().encode(
        JSON.stringify({
          ok: true,
          bearerToken: 'gvdev_mobile_parsed_01',
          deviceId: 'dev_mobile_02',
          deviceName: 'iPhone 16 Pro',
          principalId: 'owner-ios',
          scopes: ['read', 'write'],
        }),
      ),
    }));
    const customSocketFactory = async () => {
      throw new Error('custom socketFactory sentinel');
    };

    const sessionClient = new MobileSessionClient({
      adapter,
      nowFn: () => 1_700_000_600_000,
    });

    // 1. Pair using ALREADY-PARSED pairing object + custom socketFactory
    const pairRes = await sessionClient.pairOverRelay({
      environmentId: 'env-a',
      pairing: parsedPairing,
      pairCode: '123456',
      deviceName: 'iPhone 16 Pro',
      dialer: stubDialer.dialer,
      socketFactory: customSocketFactory,
    });
    expect(pairRes.credential.relayPairing?.startsWith('gvrelay1.')).toBe(true);
    const saved = await sessionClient.vault.loadCredential('env-a');
    expect(saved?.relayPairing?.startsWith('gvrelay1.')).toBe(true);

    // 2. Resume purely from Keychain WITHOUT directRoutes -> succeeds via persisted gvrelay1.*
    sessionClient.pool.removeEnvironment('env-a');
    const resumed = await sessionClient.resumeEnvironment({
      environmentId: 'env-a',
      socketFactory: customSocketFactory,
    });
    expect(resumed).not.toBeNull();
    const envRecord = sessionClient.pool.listEnvironments().find((e) => e.environmentId === 'env-a');
    expect(envRecord?.routes.some((r) => r.kind === 'relay')).toBe(true);

    // 3. Multi-environment liveActivities isolation, session.deleted pruning, forgetEnvironment cleanup & LRU 128 cap
    const clientA = sessionClient.pool.registerEnvironment({
      environmentId: 'env-iso-a',
      routes: [{ kind: 'lan', url: 'ws://192.168.1.20:4878/ws' }],
    });
    const clientB = sessionClient.pool.registerEnvironment({
      environmentId: 'env-iso-b',
      routes: [{ kind: 'lan', url: 'ws://192.168.1.21:4878/ws' }],
    });
    // Re-track via resume/forget or direct pool events: register through pairOverRelay on two envs
    const pairA = await sessionClient.pairOverRelay({
      environmentId: 'env-live-a',
      pairing: parsedPairing,
      pairCode: '111111',
      deviceName: 'Host A',
      dialer: stubDialer.dialer,
    });
    const pairB = await sessionClient.pairOverRelay({
      environmentId: 'env-live-b',
      pairing: parsedPairing,
      pairCode: '222222',
      deviceName: 'Host B',
      dialer: stubDialer.dialer,
    });
    expect(clientA).toBeDefined();
    expect(clientB).toBeDefined();

    // Emit turn.started for SAME sessionId on both env-live-a and env-live-b, then delete on env-live-a only
    const emitToClient = (c: GoodVibesClient, ev: EventEnvelope): void => {
      const raw = Reflect.get(c, 'eventListeners');
      if (raw instanceof Set) {
        for (const l of raw) {
          if (typeof l === 'function') l(ev);
        }
      }
    };
    emitToClient(pairA.client, {
      seq: 1,
      eventId: 'e1',
      ts: 1000,
      sessionId: 'shared_sess',
      event: { type: 'turn.started', sessionId: 'shared_sess', turnId: 't_a', driverId: 'native', userMessageId: 'u_a', assistantMessageId: 'a_a' },
    });
    emitToClient(pairB.client, {
      seq: 1,
      eventId: 'e2',
      ts: 1001,
      sessionId: 'shared_sess',
      event: { type: 'turn.started', sessionId: 'shared_sess', turnId: 't_b', driverId: 'native', userMessageId: 'u_b', assistantMessageId: 'a_b' },
    });
    expect(sessionClient.getLiveActivity('shared_sess', 'env-live-a')?.status).toBe('running');
    expect(sessionClient.getLiveActivity('shared_sess', 'env-live-b')?.status).toBe('running');

    // Deleting session on env-live-a removes ONLY env-live-a's entry
    emitToClient(pairA.client, {
      seq: 2,
      eventId: 'e3',
      ts: 1002,
      sessionId: 'shared_sess',
      event: { type: 'session.deleted', sessionId: 'shared_sess' },
    });
    expect(sessionClient.getLiveActivity('shared_sess', 'env-live-a')).toBeUndefined();
    expect(sessionClient.getLiveActivity('shared_sess', 'env-live-b')?.status).toBe('running');

    // LRU cap (128) prevents unbounded growth
    for (let i = 0; i < 140; i += 1) {
      emitToClient(pairB.client, {
        seq: i + 10,
        eventId: `ev_cap_${i}`,
        ts: 2000 + i,
        sessionId: `sess_cap_${i}`,
        event: { type: 'turn.started', sessionId: `sess_cap_${i}`, turnId: `t_${i}`, driverId: 'native', userMessageId: `u_${i}`, assistantMessageId: `a_${i}` },
      });
    }
    expect(sessionClient.getLiveActivity('sess_cap_0', 'env-live-b')).toBeUndefined();
    expect(sessionClient.getLiveActivity('sess_cap_139', 'env-live-b')?.status).toBe('running');

    // forgetEnvironment removes all remaining liveActivities for that environment
    await sessionClient.forgetEnvironment('env-live-b');
    expect(sessionClient.getLiveActivity('sess_cap_139', 'env-live-b')).toBeUndefined();

    sessionClient.dispose();
  });
});
