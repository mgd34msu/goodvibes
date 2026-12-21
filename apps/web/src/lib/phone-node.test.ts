import { afterEach, describe, expect, test } from 'bun:test';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import {
  PhoneNodeExecutor,
  attachDaemonDispatch,
  clearPhoneNodeIdentity,
  createBrowserCapabilityBindings,
  drainPendingPhoneCommands,
  loadDeviceGrants,
  loadPhoneNodeIdentity,
  parseDispatchEnvelope,
  savePhoneNodeIdentity,
  type ExecutedWorkStatus,
  type PhoneNodeDispatchClient,
} from './phone-node.ts';
import {
  PUSH_DEVICE_ID_KEY,
  PUSH_ENDPOINT_KEY,
  applicationServerKeysEqual,
  reconcilePushSubscriptionOnOpen,
  sendTestPush,
  subscribeDevicePush,
  syncPushSubscriptionChange,
  unsubscribeDevicePush,
} from './push-client.ts';
import { normalizeDeepLinkPath, parseWorkApprovalParams } from './work-deeplink.ts';

class MemoryStorage {
  private readonly map = new Map<string, string>();
  getItem(k: string): string | null {
    return this.map.has(k) ? this.map.get(k)! : null;
  }
  setItem(k: string, v: string): void {
    this.map.set(k, v);
  }
  removeItem(k: string): void {
    this.map.delete(k);
  }
}

const origWindow = (globalThis as { window?: unknown }).window;
const origNavigator = (globalThis as { navigator?: unknown }).navigator;
const origNotification = (globalThis as { Notification?: unknown }).Notification;
const origDocument = (globalThis as { document?: unknown }).document;
const origImageCapture = (globalThis as { ImageCapture?: unknown }).ImageCapture;
const origOffscreenCanvas = (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas;

afterEach(() => {
  if (origWindow === undefined) delete (globalThis as { window?: unknown }).window;
  else (globalThis as { window?: unknown }).window = origWindow;
  if (origNavigator === undefined) delete (globalThis as { navigator?: unknown }).navigator;
  else (globalThis as { navigator?: unknown }).navigator = origNavigator;
  if (origNotification === undefined) delete (globalThis as { Notification?: unknown }).Notification;
  else (globalThis as { Notification?: unknown }).Notification = origNotification;
  if (origDocument === undefined) delete (globalThis as { document?: unknown }).document;
  else (globalThis as { document?: unknown }).document = origDocument;
  if (origImageCapture === undefined) delete (globalThis as { ImageCapture?: unknown }).ImageCapture;
  else (globalThis as { ImageCapture?: unknown }).ImageCapture = origImageCapture;
  if (origOffscreenCanvas === undefined) delete (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas;
  else (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas = origOffscreenCanvas;
});

describe('PhoneNodeExecutor grants, idempotency, and activity log', () => {
  test('enforces allow/deny/ask device grants and deduplicates work across reloads', async () => {
    const storage = new MemoryStorage();
    (globalThis as { window?: unknown }).window = { localStorage: storage };

    savePhoneNodeIdentity({ nodeId: 'dev_pixel', label: 'Pixel 9' });
    expect(loadPhoneNodeIdentity()).toEqual({ nodeId: 'dev_pixel', label: 'Pixel 9' });

    let clipboardCalls = 0;
    let persisted: Array<readonly [string, ExecutedWorkStatus]> = [];

    const executor = new PhoneNodeExecutor(
      { camera: 'deny', screen: 'ask', location: 'ask', clipboard: 'allow' },
      {
        async readClipboard() {
          clipboardCalls += 1;
          return 'copied-text';
        },
        async getLocation() {
          return { latitude: 37.77, longitude: -122.41, accuracy: 5 };
        },
      },
      (entries) => {
        persisted = [...entries];
      },
      [],
    );

    // 1. Denied capability never invokes binding
    const denied = await executor.executeWork({ workId: 'w_deny', capability: 'camera' });
    expect(denied.status).toBe('failed');
    expect(denied.error).toContain('denied');

    // 2. Ask capability rejects when confirmation declines
    const rejected = await executor.executeWork({ workId: 'w_ask_no', capability: 'location' }, async () => false);
    expect(rejected.status).toBe('failed');
    expect(rejected.error).toContain('confirmation');

    // 3. Ask capability executes when confirmation approves
    const approved = await executor.executeWork({ workId: 'w_ask_yes', capability: 'location' }, async () => true);
    expect(approved.status).toBe('completed');
    expect(approved.result).toEqual({ latitude: 37.77, longitude: -122.41, accuracy: 5 });

    // 4. Allowed capability executes once and deduplicates repeat workId
    const first = await executor.executeWork({ workId: 'w_clip', capability: 'clipboard' });
    const dup = await executor.executeWork({ workId: 'w_clip', capability: 'clipboard' });
    expect(first.status).toBe('completed');
    expect(first.deduplicated).toBe(false);
    expect(dup.status).toBe('completed');
    expect(dup.deduplicated).toBe(true);
    expect(clipboardCalls).toBe(1);

    // 5. Seeded reload executor refuses to re-execute previously persisted workId
    const reloaded = new PhoneNodeExecutor(
      { camera: 'allow', screen: 'allow', location: 'allow', clipboard: 'allow' },
      {
        async readClipboard() {
          clipboardCalls += 1;
          return 'should-not-run';
        },
      },
      () => {},
      persisted,
    );
    const afterReload = await reloaded.executeWork({ workId: 'w_clip', capability: 'clipboard' });
    expect(afterReload.deduplicated).toBe(true);
    expect(clipboardCalls).toBe(1);
    expect(executor.getActivity().length).toBe(4);
    expect(executor.getExecutedCount()).toBe(4);

    // 6. Unbind clears in-memory executed markers so rebinding allows fresh execution
    executor.clearExecutedMarkers();
    expect(executor.getExecutedCount()).toBe(0);
    expect(persisted).toEqual([]);
    const reExecuted = await executor.executeWork({ workId: 'w_clip', capability: 'clipboard' });
    expect(reExecuted.deduplicated).toBe(false);
    expect(reExecuted.status).toBe('completed');
    expect(clipboardCalls).toBe(2);

    clearPhoneNodeIdentity();
    expect(loadPhoneNodeIdentity()).toBeNull();
  });
});

describe('push-client VAPID rotation, startup reconciliation, and test push', () => {
  test('applicationServerKeysEqual compares VAPID key buffers byte-for-byte', () => {
    const a = new Uint8Array([1, 2, 3, 4]);
    const b = new Uint8Array([1, 2, 3, 5]);
    expect(applicationServerKeysEqual(a.buffer, new Uint8Array([1, 2, 3, 4]))).toBe(true);
    expect(applicationServerKeysEqual(a.buffer, b)).toBe(false);
    expect(applicationServerKeysEqual(null, a)).toBe(false);
  });

  test('subscribeDevicePush rotates mismatched VAPID key, persists deviceId, and reconcile heals changes', async () => {
    const storage = new MemoryStorage();
    let currentSub: {
      endpoint: string;
      options: { applicationServerKey: ArrayBuffer };
      unsubscribe(): Promise<boolean>;
      toJSON(): { endpoint: string; keys: { p256dh: string; auth: string } };
    } | null = {
      endpoint: 'https://push.example/old',
      options: { applicationServerKey: new Uint8Array([9, 9, 9]).buffer },
      async unsubscribe() {
        currentSub = null;
        return true;
      },
      toJSON() {
        return { endpoint: this.endpoint, keys: { p256dh: 'old_p256dh_12345678', auth: 'old_auth_1' } };
      },
    };

    const calls: Array<{ readonly method: string; readonly params: Record<string, unknown> }> = [];
    const fakeClient = {
      async call<T>(method: string, params: Record<string, unknown>): Promise<T> {
        calls.push({ method, params });
        if (method === 'remote.vapidKey') {
          return { publicKeyBase64Url: 'AQID' } as T; // [1, 2, 3]
        }
        return {} as T;
      },
    } as unknown as GoodVibesClient;

    (globalThis as { window?: unknown }).window = {
      isSecureContext: true,
      PushManager: function PushManager() {},
      localStorage: storage,
    };
    (globalThis as { Notification?: unknown }).Notification = {
      permission: 'granted',
      async requestPermission() {
        return 'granted' as const;
      },
    };
    (globalThis as { navigator?: unknown }).navigator = {
      serviceWorker: {
        ready: Promise.resolve({
          pushManager: {
            async getSubscription() {
              return currentSub;
            },
            async subscribe(opts: { applicationServerKey: Uint8Array }) {
              const keyBuf = opts.applicationServerKey.slice().buffer;
              currentSub = {
                endpoint: 'https://push.example/rotated',
                options: { applicationServerKey: keyBuf },
                async unsubscribe() {
                  currentSub = null;
                  return true;
                },
                toJSON() {
                  return { endpoint: this.endpoint, keys: { p256dh: 'new_p256dh_12345678', auth: 'new_auth_1' } };
                },
              };
              return currentSub;
            },
          },
        }),
      },
    };

    const subRes = await subscribeDevicePush(fakeClient, 'dev_1');
    expect(subRes.rotated).toBe(true);
    expect(subRes.endpoint).toBe('https://push.example/rotated');
    expect(storage.getItem(PUSH_DEVICE_ID_KEY)).toBe('dev_1');
    expect(storage.getItem(PUSH_ENDPOINT_KEY)).toBe('https://push.example/rotated');
    // VAPID rotation unregisters stale previous endpoint after registering new one
    expect(
      calls.some(
        (c) =>
          c.method === 'remote.unregisterPush' &&
          c.params['deviceId'] === 'dev_1' &&
          c.params['endpoint'] === 'https://push.example/old',
      ),
    ).toBe(true);

    // Reconcile when nothing changed -> noop
    const callCountBeforeNoop = calls.length;
    expect(await reconcilePushSubscriptionOnOpen(fakeClient)).toBe('noop');
    expect(calls.slice(callCountBeforeNoop).some((c) => c.method === 'remote.unregisterPush')).toBe(false);

    // Simulate endpoint change while app was closed -> reconciles with daemon and unregisters stale endpoint
    currentSub!.endpoint = 'https://push.example/healed';
    expect(await reconcilePushSubscriptionOnOpen(fakeClient)).toBe('reconciled');
    expect(storage.getItem(PUSH_ENDPOINT_KEY)).toBe('https://push.example/healed');
    expect(
      calls.some(
        (c) =>
          c.method === 'remote.unregisterPush' &&
          c.params['deviceId'] === 'dev_1' &&
          c.params['endpoint'] === 'https://push.example/rotated',
      ),
    ).toBe(true);

    // Simulate SW pushsubscriptionchange rotation -> registers new endpoint and unregisters healed endpoint
    const synced = await syncPushSubscriptionChange(fakeClient, {
      endpoint: 'https://push.example/sw-rotated',
      keys: { p256dh: 'sw_p256dh_12345678', auth: 'sw_auth_1' },
    });
    expect(synced).toBe(true);
    expect(storage.getItem(PUSH_ENDPOINT_KEY)).toBe('https://push.example/sw-rotated');
    expect(
      calls.some(
        (c) =>
          c.method === 'remote.registerPush' &&
          c.params['deviceId'] === 'dev_1' &&
          c.params['endpoint'] === 'https://push.example/sw-rotated',
      ),
    ).toBe(true);
    expect(
      calls.some(
        (c) =>
          c.method === 'remote.unregisterPush' &&
          c.params['deviceId'] === 'dev_1' &&
          c.params['endpoint'] === 'https://push.example/healed',
      ),
    ).toBe(true);

    // Update browser subscription to match the SW rotated endpoint before explicit unsubscribe
    currentSub!.endpoint = 'https://push.example/sw-rotated';

    // Send test push + explicit unsubscribe with client + deviceId
    await sendTestPush(fakeClient, 'dev_1');
    expect(calls.some((c) => c.method === 'remote.dispatchPush' && c.params['deviceId'] === 'dev_1')).toBe(true);
    expect(await unsubscribeDevicePush(fakeClient, 'dev_1')).toBe(true);
    expect(storage.getItem(PUSH_ENDPOINT_KEY)).toBeNull();
    expect(
      calls.some(
        (c) =>
          c.method === 'remote.unregisterPush' &&
          c.params['deviceId'] === 'dev_1' &&
          c.params['endpoint'] === 'https://push.example/sw-rotated',
      ),
    ).toBe(true);
  });

  test('normalizeDeepLinkPath handles hash, slash-hash, and path-only SW notification URLs', () => {
    expect(normalizeDeepLinkPath('#/work')).toBe('work');
    expect(normalizeDeepLinkPath('/#/work')).toBe('work');
    expect(normalizeDeepLinkPath('/work')).toBe('work');
    expect(normalizeDeepLinkPath('work')).toBe('work');
    expect(normalizeDeepLinkPath('/work?approvalId=apr_42&approvalAction=deny')).toBe(
      'work?approvalId=apr_42&approvalAction=deny',
    );
    expect(normalizeDeepLinkPath('/session/sess_9')).toBe('session/sess_9');
    expect(normalizeDeepLinkPath('/#/chat?sessionId=s1&inspector=fleet')).toBe('chat?sessionId=s1&inspector=fleet');
    expect(normalizeDeepLinkPath('/')).toBe('');
    expect(normalizeDeepLinkPath('#/')).toBe('');

    const [, queryStr] = normalizeDeepLinkPath('/work?approvalId=apr_42&approvalAction=deny').split('?');
    const parsed = parseWorkApprovalParams(new URLSearchParams(queryStr ?? ''));
    expect(parsed.initialTab).toBe('approvals');
    expect(parsed.pendingApproval).toEqual({ approvalId: 'apr_42', action: 'deny' });
  });
});

describe('PhoneNodeExecutor attachDaemonDispatch and real camera/screen frame capture', () => {
  test('attachDaemonDispatch filters target device, enforces per-capability consent, executes capabilities, reports RPC results, and unsubscribes cleanly', async () => {
    const storage = new MemoryStorage();
    (globalThis as { window?: unknown }).window = { localStorage: storage };
    savePhoneNodeIdentity({ nodeId: 'dev_pixel_9', label: 'Pixel 9' });

    const listeners = new Set<(env: unknown) => void>();
    const rpcReports: Array<{ readonly method: string; readonly params: Record<string, unknown>; readonly idempotencyKey?: string | undefined }> = [];
    let rpcWaiter: (() => void) | null = null;
    const waitForReports = (targetCount: number): Promise<void> => {
      if (rpcReports.length >= targetCount) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const check = (): void => {
          if (rpcReports.length >= targetCount) {
            rpcWaiter = null;
            resolve();
          }
        };
        rpcWaiter = check;
      });
    };

    const fakeClient: PhoneNodeDispatchClient = {
      subscribeEvents(fn) {
        listeners.add(fn);
        return () => { listeners.delete(fn); };
      },
      async call<T>(method: string, params?: unknown, idempotencyKey?: string): Promise<T> {
        rpcReports.push({ method, params: (params ?? {}) as Record<string, unknown>, idempotencyKey });
        rpcWaiter?.();
        return { ok: true } as T;
      },
    };
    const emitEvent = (env: unknown): void => {
      for (const fn of [...listeners]) fn(env);
    };

    const askedCaps: string[] = [];
    let cameraCalls = 0;
    let notifyCalls = 0;
    const executor = new PhoneNodeExecutor(
      { camera: 'deny', screen: 'ask', location: 'ask', clipboard: 'allow', notify: 'allow' },
      {
        async readClipboard() {
          return 'daemon-requested-clip';
        },
        async captureCamera() {
          cameraCalls += 1;
          return { width: 640, height: 480, mimeType: 'image/jpeg', imageDataUrl: 'data:image/jpeg;base64,AAAA', byteLength: 3 };
        },
        async captureScreen() {
          return { width: 1280, height: 720, mimeType: 'image/png', imageDataUrl: 'data:image/png;base64,BBBB', byteLength: 3 };
        },
        async sendNotification(params) {
          notifyCalls += 1;
          return { delivered: true, title: params?.title ?? 'GoodVibes', body: params?.body };
        },
      },
      () => {},
      [],
    );

    const detach = attachDaemonDispatch(fakeClient, {
      executor,
      drainOnAttach: false,
      listenWakeEvents: false,
      confirmAsk: async (cap) => {
        askedCaps.push(cap);
        return cap === 'screen';
      },
    });

    // 1. Event targeting a DIFFERENT device is ignored completely
    emitEvent({
      seq: 1,
      event: { type: 'phone.command', targetDeviceId: 'dev_other_phone', workId: 'w_other', capability: 'clipboard' },
    });
    await Promise.resolve();
    expect(rpcReports).toHaveLength(0);

    // 2. Allowed `phone.command` (clipboard) executes and reports via `phone.commandResult` using daemon `output` field
    emitEvent({
      seq: 2,
      event: { type: 'phone.command', targetDeviceId: 'dev_pixel_9', workId: 'w_clip_1', capability: 'clipboard' },
    });
    await waitForReports(1);
    expect(rpcReports[0]?.method).toBe('phone.commandResult');
    expect(rpcReports[0]?.idempotencyKey).toBe('phone_cmd_res_w_clip_1');
    expect(rpcReports[0]?.params['commandId']).toBe('w_clip_1');
    expect(rpcReports[0]?.params['ok']).toBe(true);
    expect(rpcReports[0]?.params['output']).toBe('daemon-requested-clip');
    expect('result' in (rpcReports[0]?.params ?? {})).toBe(false);

    // 3. Denied `phone.command` (camera) NEVER invokes binding, reports structured failure
    emitEvent({
      seq: 3,
      event: { type: 'phone.command', targetDeviceId: 'dev_pixel_9', workId: 'w_cam_deny', capability: 'camera' },
    });
    await waitForReports(2);
    expect(cameraCalls).toBe(0);
    expect(rpcReports[1]?.method).toBe('phone.commandResult');
    expect(rpcReports[1]?.params['commandId']).toBe('w_cam_deny');
    expect(rpcReports[1]?.params['ok']).toBe(false);
    expect(String(rpcReports[1]?.params['error'])).toContain('denied');

    // 4. `node.dispatch` with `ask` grant (screen -> approved) executes and reports via `device.commandResult`
    emitEvent({
      seq: 4,
      event: { type: 'node.dispatch', deviceId: 'dev_pixel_9', commandId: 'w_screen_ok', capability: 'screen' },
    });
    await waitForReports(3);
    expect(askedCaps).toContain('screen');
    expect(rpcReports[2]?.method).toBe('device.commandResult');
    expect(rpcReports[2]?.params['commandId']).toBe('w_screen_ok');
    expect(rpcReports[2]?.params['ok']).toBe(true);
    expect((rpcReports[2]?.params['output'] as { imageDataUrl?: string }).imageDataUrl).toBe('data:image/png;base64,BBBB');

    // 5. `notify` capability executes with params
    emitEvent({
      seq: 5,
      event: {
        type: 'phone.command',
        nodeId: 'dev_pixel_9',
        workId: 'w_notify_1',
        capability: 'notify',
        params: { title: 'Build Finished', body: 'All tests green' },
      },
    });
    await waitForReports(4);
    expect(notifyCalls).toBe(1);
    expect(rpcReports[3]?.params['ok']).toBe(true);
    expect(rpcReports[3]?.params['output']).toEqual({ delivered: true, title: 'Build Finished', body: 'All tests green' });

    // 6. Unsubscribe detaches cleanly and ignores subsequent events
    detach();
    expect(listeners.size).toBe(0);
    emitEvent({
      seq: 6,
      event: { type: 'phone.command', targetDeviceId: 'dev_pixel_9', workId: 'w_after_detach', capability: 'clipboard' },
    });
    await Promise.resolve();
    expect(rpcReports).toHaveLength(4);
  });

  test('matches daemon rpc-system.ts exact phone.command/args/output schema and drains phone.pendingCommands on attach and wake', async () => {
    const storage = new MemoryStorage();
    const windowListeners = new Map<string, Set<() => void>>();
    const swListeners = new Set<(ev: MessageEvent) => void>();
    (globalThis as { window?: unknown }).window = {
      localStorage: storage,
      addEventListener: (type: string, cb: () => void) => {
        let set = windowListeners.get(type);
        if (!set) {
          set = new Set();
          windowListeners.set(type, set);
        }
        set.add(cb);
      },
      removeEventListener: (type: string, cb: () => void) => {
        windowListeners.get(type)?.delete(cb);
      },
    };
    (globalThis as { navigator?: unknown }).navigator = {
      serviceWorker: {
        addEventListener: (_type: string, cb: (ev: MessageEvent) => void) => {
          swListeners.add(cb);
        },
        removeEventListener: (_type: string, cb: (ev: MessageEvent) => void) => {
          swListeners.delete(cb);
        },
      },
    };
    savePhoneNodeIdentity({ nodeId: 'dev_pixel_exact', label: 'Pixel Exact' });

    // Verify exact daemon envelope formats parse cleanly
    expect(parseDispatchEnvelope({
      event: 'phone.command',
      commandId: 'phcmd_1',
      deviceId: 'dev_pixel_exact',
      command: 'notify',
      args: { title: 'Hello', body: 'World' },
      createdAt: 100,
    })).toEqual({
      eventType: 'phone.command',
      workId: 'phcmd_1',
      rawCapability: 'notify',
      targetDeviceId: 'dev_pixel_exact',
      params: { title: 'Hello', body: 'World' },
    });
    expect(parseDispatchEnvelope({
      data: {
        kind: 'phone.command',
        commandId: 'phcmd_push_1',
        deviceId: 'dev_pixel_exact',
        command: 'phone.clipboard',
      },
    })).toEqual({
      eventType: 'phone.command',
      workId: 'phcmd_push_1',
      rawCapability: 'clipboard',
      targetDeviceId: 'dev_pixel_exact',
    });

    const pendingQueue: Array<Record<string, unknown>> = [
      {
        event: 'phone.command',
        commandId: 'phcmd_queued_1',
        deviceId: 'dev_pixel_exact',
        command: 'notify',
        args: { title: 'Queued Alert', body: 'Delivered after offline wake' },
        createdAt: 101,
      },
    ];
    const reportedResults: Array<Record<string, unknown>> = [];
    let reportWaiter: (() => void) | null = null;
    const waitForReported = (count: number): Promise<void> => {
      if (reportedResults.length >= count) return Promise.resolve();
      return new Promise<void>((resolve) => {
        reportWaiter = () => {
          if (reportedResults.length >= count) {
            reportWaiter = null;
            resolve();
          }
        };
      });
    };

    const fakeClient: PhoneNodeDispatchClient = {
      subscribeEvents: () => () => {},
      async call<T>(method: string, params?: unknown): Promise<T> {
        const rec = (params ?? {}) as Record<string, unknown>;
        if (method === 'phone.pendingCommands') {
          expect(rec['deviceId']).toBe('dev_pixel_exact');
          return { commands: [...pendingQueue] } as T;
        }
        if (method === 'phone.commandResult') {
          // Enforce daemon rpc-system.ts Zod schema keys strictly
          expect(typeof rec['commandId']).toBe('string');
          expect(typeof rec['ok']).toBe('boolean');
          expect('result' in rec).toBe(false);
          const idx = pendingQueue.findIndex((c) => c['commandId'] === rec['commandId']);
          if (idx !== -1) pendingQueue.splice(idx, 1);
          reportedResults.push(rec);
          reportWaiter?.();
          return { ok: true, resolved: true } as T;
        }
        return { ok: true } as T;
      },
    };

    const executor = new PhoneNodeExecutor(
      { clipboard: 'allow', notify: 'allow' },
      {
        async readClipboard() {
          return 'clip-from-wake';
        },
        async sendNotification(params) {
          return { delivered: true, title: params?.title ?? 'GoodVibes', body: params?.body };
        },
      },
      () => {},
      [],
    );

    // 1. Attach automatically drains phone.pendingCommands!
    const detach = attachDaemonDispatch(fakeClient, { executor });
    await waitForReported(1);
    expect(reportedResults[0]).toEqual({
      commandId: 'phcmd_queued_1',
      ok: true,
      output: { delivered: true, title: 'Queued Alert', body: 'Delivered after offline wake' },
      deviceId: 'dev_pixel_exact',
    });

    // 2. Enqueue a second command and trigger window 'focus' wake -> drains automatically!
    pendingQueue.push({
      event: 'phone.command',
      commandId: 'phcmd_wake_2',
      deviceId: 'dev_pixel_exact',
      command: 'clipboard',
      createdAt: 102,
    });
    for (const cb of windowListeners.get('focus') ?? []) cb();
    await waitForReported(2);
    expect(reportedResults[1]).toEqual({
      commandId: 'phcmd_wake_2',
      ok: true,
      output: 'clip-from-wake',
      deviceId: 'dev_pixel_exact',
    });

    // 3. Forged SW push payload NEVER executes directly; SW wakeup triggers daemon-authorized `phone.pendingCommands` drain!
    for (const cb of swListeners) {
      cb({
        data: {
          type: 'goodvibes:phone-command',
          kind: 'phone.command',
          commandId: 'forged_unqueued_cmd',
          deviceId: 'dev_pixel_exact',
          command: 'clipboard',
        },
      } as MessageEvent);
    }
    await Promise.resolve();
    await Promise.resolve();
    expect(reportedResults).toHaveLength(2);

    pendingQueue.push({
      event: 'phone.command',
      commandId: 'phcmd_push_3',
      deviceId: 'dev_pixel_exact',
      command: 'clipboard',
      createdAt: 103,
    });
    for (const cb of swListeners) {
      cb({
        data: {
          type: 'goodvibes:phone-command',
          kind: 'phone.command',
          originatingPush: true,
        },
      } as MessageEvent);
    }
    await waitForReported(3);
    expect(reportedResults[2]).toEqual({
      commandId: 'phcmd_push_3',
      ok: true,
      output: 'clip-from-wake',
      deviceId: 'dev_pixel_exact',
    });

    // 4. Standalone drainPendingPhoneCommands helper returns 0 when queue is empty
    expect(await drainPendingPhoneCommands(fakeClient, { executor })).toBe(0);

    detach();
    expect(windowListeners.get('focus')?.size ?? 0).toBe(0);
    expect(swListeners.size).toBe(0);
  });

  test('captureCamera uses ImageCapture.grabFrame() + OffscreenCanvas, returns bounded imageDataUrl/byteLength, and always stops tracks', async () => {
    let stoppedCount = 0;
    let bitmapClosed = false;
    let drawnDims: readonly [number, number] = [0, 0];

    const fakeTrack = {
      getSettings: () => ({ width: 2560, height: 1440 }),
      stop: () => { stoppedCount += 1; },
    };
    const fakeStream = {
      getVideoTracks: () => [fakeTrack],
      getTracks: () => [fakeTrack],
    };

    (globalThis as { navigator?: unknown }).navigator = {
      mediaDevices: {
        getUserMedia: async () => fakeStream,
      },
    };
    (globalThis as { ImageCapture?: unknown }).ImageCapture = class FakeImageCapture {
      async grabFrame() {
        return {
          width: 2560,
          height: 1440,
          close: () => { bitmapClosed = true; },
        };
      }
    };
    (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas = class FakeOffscreenCanvas {
      constructor(public width: number, public height: number) {}
      getContext(type: string) {
        if (type !== '2d') return null;
        return {
          drawImage: (_img: unknown, _x: number, _y: number, w: number, h: number) => {
            drawnDims = [w, h];
          },
        };
      }
      async convertToBlob(opts?: { type?: string }) {
        return new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])], { type: opts?.type ?? 'image/jpeg' });
      }
    };

    const bindings = createBrowserCapabilityBindings();
    const res = await bindings.captureCamera!({ maxWidth: 1280, maxHeight: 1280 });

    expect(res.width).toBe(1280);
    expect(res.height).toBe(720);
    expect(drawnDims).toEqual([1280, 720]);
    expect(res.mimeType).toBe('image/jpeg');
    expect(res.imageDataUrl).toStartWith('data:image/jpeg;base64,');
    expect(res.byteLength).toBe(6);
    expect(res.captureUnavailableReason).toBeUndefined();
    expect(bitmapClosed).toBe(true);
    expect(stoppedCount).toBe(1);
  });

  test('captureScreen draws via HTMLVideoElement + HTMLCanvasElement, enforces maxBytes, and stops tracks on fallback or error', async () => {
    let stoppedCount = 0;
    let videoSrcCleared = false;
    const seenQualities: number[] = [];

    const makeStream = () => {
      const track = {
        getSettings: () => ({ width: 800, height: 600 }),
        stop: () => { stoppedCount += 1; },
      };
      return {
        getVideoTracks: () => [track],
        getTracks: () => [track],
      };
    };

    (globalThis as { navigator?: unknown }).navigator = {
      mediaDevices: {
        getDisplayMedia: async () => makeStream(),
        getUserMedia: async () => makeStream(),
      },
    };
    delete (globalThis as { ImageCapture?: unknown }).ImageCapture;
    delete (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas;

    (globalThis as { document?: unknown }).document = {
      createElement: (tag: string) => {
        if (tag === 'video') {
          let srcObj: unknown = null;
          return {
            muted: false,
            playsInline: false,
            readyState: 2,
            videoWidth: 800,
            videoHeight: 600,
            get srcObject() { return srcObj; },
            set srcObject(v: unknown) {
              srcObj = v;
              if (v === null) videoSrcCleared = true;
            },
            pause: () => {},
          };
        }
        if (tag === 'canvas') {
          return {
            width: 0,
            height: 0,
            getContext: () => ({ drawImage: () => {} }),
            toDataURL: (mime: string, quality = 0.9) => {
              seenQualities.push(quality);
              // First PNG call returns oversized payload (> 2048 bytes), reduced JPEG quality fits!
              if (mime === 'image/png') {
                return `data:image/png;base64,${'A'.repeat(4000)}`;
              }
              return `data:image/jpeg;base64,${'B'.repeat(400)}`;
            },
          };
        }
        return null;
      },
    };

    const bindings = createBrowserCapabilityBindings();
    const screenRes = await bindings.captureScreen!({ maxBytes: 2048 });
    expect(screenRes.width).toBe(800);
    expect(screenRes.height).toBe(600);
    expect(screenRes.mimeType).toBe('image/jpeg');
    expect(screenRes.imageDataUrl).toStartWith('data:image/jpeg;base64,');
    expect((screenRes.byteLength ?? 0)).toBeLessThanOrEqual(2048);
    expect(seenQualities.length).toBeGreaterThanOrEqual(2);
    expect(videoSrcCleared).toBe(true);
    expect(stoppedCount).toBe(1);

    // Headless fallback (no document, no ImageCapture, no OffscreenCanvas) returns explicit captureUnavailableReason & still stops tracks!
    delete (globalThis as { document?: unknown }).document;
    const headlessRes = await bindings.captureCamera!();
    expect(headlessRes.width).toBe(800);
    expect(headlessRes.height).toBe(600);
    expect(headlessRes.imageDataUrl).toBeUndefined();
    expect(headlessRes.captureUnavailableReason).toBeDefined();
    expect(stoppedCount).toBe(2);

    // Throwing ImageCapture.grabFrame() STILL stops tracks in finally!
    (globalThis as { ImageCapture?: unknown }).ImageCapture = class BrokenImageCapture {
      async grabFrame() {
        throw new Error('hardware-frame-grab-failed');
      }
    };
    await expect(bindings.captureCamera!()).rejects.toThrow('hardware-frame-grab-failed');
    expect(stoppedCount).toBe(3);
  });

  test('captureFrameFromStream settles on track ended and bounded timeout without leaking MediaStream tracks', async () => {
    delete (globalThis as { ImageCapture?: unknown }).ImageCapture;
    delete (globalThis as { OffscreenCanvas?: unknown }).OffscreenCanvas;

    // Case 1: Track fires 'ended' while detached <video> is stuck at readyState 0
    let stoppedEnded = 0;
    const trackListeners = new Map<string, Set<() => void>>();
    const endedTrack = {
      readyState: 'live',
      getSettings: () => ({ width: 0, height: 0 }),
      stop: () => { stoppedEnded += 1; },
      addEventListener: (type: string, cb: () => void) => {
        const set = trackListeners.get(type) ?? new Set();
        set.add(cb);
        trackListeners.set(type, set);
      },
      removeEventListener: (type: string, cb: () => void) => {
        trackListeners.get(type)?.delete(cb);
      },
    };
    let videoListenersRemoved = 0;
    (globalThis as { navigator?: unknown }).navigator = {
      mediaDevices: {
        getUserMedia: async () => ({
          getVideoTracks: () => [endedTrack],
          getTracks: () => [endedTrack],
        }),
      },
    };
    (globalThis as { document?: unknown }).document = {
      createElement: (tag: string) => {
        if (tag === 'video') {
          return {
            muted: false,
            playsInline: false,
            readyState: 0,
            videoWidth: 0,
            videoHeight: 0,
            srcObject: null,
            play: () => Promise.reject(new Error('autoplay-blocked')),
            pause: () => {},
            addEventListener: () => {},
            removeEventListener: () => { videoListenersRemoved += 1; },
          };
        }
        return null;
      },
    };

    const bindings = createBrowserCapabilityBindings();
    const capturePromise = bindings.captureCamera!({ timeoutMs: 5_000 });
    // Flush microtasks so waitForVideoReady attaches its track 'ended' listener
    await Promise.resolve();
    await Promise.resolve();
    endedTrack.readyState = 'ended';
    for (const cb of [...(trackListeners.get('ended') ?? [])]) cb();

    const endedRes = await capturePromise;
    expect(endedRes.captureUnavailableReason).toContain('zero-dimension');
    expect(stoppedEnded).toBe(1);
    expect(videoListenersRemoved).toBeGreaterThanOrEqual(3);

    // Case 2: Detached <video> never fires any event and track never ends -> bounded timeout settles and stops tracks
    let stoppedTimeout = 0;
    const stalledTrack = {
      readyState: 'live',
      getSettings: () => ({ width: 0, height: 0 }),
      stop: () => { stoppedTimeout += 1; },
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    (globalThis as { navigator?: unknown }).navigator = {
      mediaDevices: {
        getUserMedia: async () => ({
          getVideoTracks: () => [stalledTrack],
          getTracks: () => [stalledTrack],
        }),
      },
    };
    const timeoutRes = await bindings.captureCamera!({ timeoutMs: 15 });
    expect(timeoutRes.captureUnavailableReason).toContain('zero-dimension');
    expect(stoppedTimeout).toBe(1);
  });

  test('PhoneNodeExecutor bounds executed map to 200 entries with LRU eviction and never retains imageDataUrl payloads', async () => {
    const bigDataUrl = `data:image/jpeg;base64,${'X'.repeat(50_000)}`;
    const executor = new PhoneNodeExecutor(
      { camera: 'allow', screen: 'allow', location: 'allow', clipboard: 'allow', notify: 'allow' },
      {
        async captureCamera() {
          return {
            width: 640,
            height: 480,
            mimeType: 'image/jpeg',
            byteLength: 37_500,
            imageDataUrl: bigDataUrl,
          };
        },
        async readClipboard() {
          return 'short-text';
        },
      },
      () => {},
      [],
    );

    // Initial execution returns full imageDataUrl, while deduplicated cached entry omits imageDataUrl
    const first = await executor.executeWork({ workId: 'cam_0', capability: 'camera' });
    expect(first.status).toBe('completed');
    expect(first.deduplicated).toBe(false);
    expect((first.result as { imageDataUrl?: string }).imageDataUrl).toBe(bigDataUrl);

    const dup = await executor.executeWork({ workId: 'cam_0', capability: 'camera' });
    expect(dup.status).toBe('completed');
    expect(dup.deduplicated).toBe(true);
    expect((dup.result as { imageDataUrl?: string; width?: number }).imageDataUrl).toBeUndefined();
    expect((dup.result as { width?: number }).width).toBe(640);

    // Exceed MAX_EXECUTED_MARKERS (200) -> map stays bounded at 200 and evicts oldest entry
    for (let i = 1; i <= 220; i += 1) {
      await executor.executeWork({ workId: `clip_${i}`, capability: 'clipboard' });
    }
    expect(executor.getExecutedCount()).toBe(200);

    // Oldest entry ('cam_0') was evicted so re-running it executes fresh instead of returning deduplicated
    const reRun = await executor.executeWork({ workId: 'cam_0', capability: 'camera' });
    expect(reRun.deduplicated).toBe(false);
    expect(executor.getExecutedCount()).toBe(200);
  });

  test('resetGrants and clearPhoneNodeIdentity clear persisted allow grants on unbind', () => {
    const storage = new MemoryStorage();
    (globalThis as { window?: unknown }).window = { localStorage: storage };
    const scope = 'https://host-unbind.example';
    savePhoneNodeIdentity({ nodeId: 'dev_unbind_1', label: 'Pixel' }, scope);
    const executor = new PhoneNodeExecutor(undefined, {}, () => {}, [], scope);
    executor.setGrant('camera', 'allow');
    executor.setGrant('clipboard', 'allow');
    expect(executor.getGrants().camera).toBe('allow');
    expect(loadDeviceGrants(scope).camera).toBe('allow');

    // Unbinding resets both in-memory grants and scoped localStorage grants back to 'ask'
    executor.resetGrants();
    clearPhoneNodeIdentity(scope);
    expect(executor.getGrants()).toEqual({
      camera: 'ask',
      screen: 'ask',
      location: 'ask',
      clipboard: 'ask',
      notify: 'ask',
    });
    expect(loadDeviceGrants(scope)).toEqual({
      camera: 'ask',
      screen: 'ask',
      location: 'ask',
      clipboard: 'ask',
      notify: 'ask',
    });
  });

  test('dispatchRawCommand aborts without invoking hardware bindings or recording workId if detached while confirmAsk is pending', async () => {
    const scope = 'https://host-detach.example';
    savePhoneNodeIdentity({ nodeId: 'dev_detach_1', label: 'Phone' }, scope);

    let cameraInvocations = 0;
    let resolveConfirm!: (approved: boolean) => void;
    const reported: Array<{ method: string; params: unknown }> = [];
    const handlers = new Set<(ev: Record<string, unknown>) => void>();

    const executor = new PhoneNodeExecutor(
      { camera: 'ask', screen: 'ask', location: 'ask', clipboard: 'ask', notify: 'ask' },
      {
        async captureCamera() {
          cameraInvocations += 1;
          return { width: 640, height: 480, mimeType: 'image/jpeg', byteLength: 10 };
        },
      },
      () => {},
      [],
      scope,
    );

    const fakeClient: PhoneNodeDispatchClient = {
      subscribeEvents(handler: (ev: unknown) => void) {
        handlers.add(handler);
        return () => { handlers.delete(handler); };
      },
      async call<T>(method: string, params?: unknown): Promise<T> {
        reported.push({ method, params });
        return {} as T;
      },
    };

    const detach = attachDaemonDispatch(fakeClient, {
      executor,
      hostScope: scope,
      nodeId: 'dev_detach_1',
      confirmAsk: () => new Promise<boolean>((resolve) => {
        resolveConfirm = resolve;
      }),
    });

    // Dispatch a camera command -> blocks awaiting confirmAsk
    for (const h of handlers) {
      h({
        event: 'phone.command',
        commandId: 'cmd_detached_1',
        deviceId: 'dev_detach_1',
        command: 'camera',
      });
    }
    await Promise.resolve();

    // User signs out / switches host -> detaches executor BEFORE approving the stale dialog
    detach();
    resolveConfirm(true);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    // Hardware binding MUST NOT execute, workId MUST NOT be recorded, and no commandResult reported to daemon
    expect(cameraInvocations).toBe(0);
    expect(executor.getExecutedCount()).toBe(0);
    expect(
      reported.filter((r) => r.method === 'phone.commandResult' || r.method === 'device.commandResult'),
    ).toHaveLength(0);
  });

  test('enforces expiresAtMs before and after confirmAsk and re-checks deny grant revocation after confirmAsk', async () => {
    const scope = 'https://host-expiry-grant.example';
    savePhoneNodeIdentity({ nodeId: 'dev_exp_1', label: 'Phone' }, scope);

    let now = 1_700_000_000_000;
    let cameraCalls = 0;
    let clipboardCalls = 0;
    const reported: Array<{ method: string; params: Record<string, unknown> }> = [];
    const handlers = new Set<(ev: Record<string, unknown>) => void>();

    const executor = new PhoneNodeExecutor(
      { camera: 'ask', clipboard: 'allow', screen: 'ask', location: 'ask', notify: 'ask' },
      {
        async captureCamera() {
          cameraCalls += 1;
          return { width: 640, height: 480, mimeType: 'image/jpeg', byteLength: 10 };
        },
        async readClipboard() {
          clipboardCalls += 1;
          return 'secret-clipboard';
        },
      },
      () => {},
      [],
      scope,
      { nowFn: () => now },
    );

    const fakeClient: PhoneNodeDispatchClient = {
      subscribeEvents(handler: (ev: unknown) => void) {
        handlers.add(handler);
        return () => { handlers.delete(handler); };
      },
      async call<T>(method: string, params?: unknown): Promise<T> {
        reported.push({ method, params: (params ?? {}) as Record<string, unknown> });
        return {} as T;
      },
    };

    // 1. Pre-dispatch expired command via daemon envelope fails closed without calling binding
    const parsedExpired = parseDispatchEnvelope({
      event: 'phone.command',
      commandId: 'cmd_pre_expired',
      deviceId: 'dev_exp_1',
      command: 'clipboard',
      expiresAtMs: now - 1_000,
    });
    expect(parsedExpired?.expiresAtMs).toBe(now - 1_000);

    let confirmResolver: ((approved: boolean) => void) | undefined;
    const detach = attachDaemonDispatch(fakeClient, {
      executor,
      hostScope: scope,
      nodeId: 'dev_exp_1',
      drainOnAttach: false,
      confirmAsk: () => new Promise<boolean>((resolve) => {
        confirmResolver = resolve;
      }),
    });

    for (const h of handlers) {
      h({
        event: 'phone.command',
        commandId: 'cmd_pre_expired',
        deviceId: 'dev_exp_1',
        command: 'clipboard',
        expiresAtMs: now - 1_000,
      });
    }
    await Promise.resolve();
    await Promise.resolve();
    expect(clipboardCalls).toBe(0);
    const preExpReport = reported.find((r) => r.params['commandId'] === 'cmd_pre_expired');
    expect(preExpReport?.params['ok']).toBe(false);
    expect(String(preExpReport?.params['error'] ?? '')).toMatch(/expired/i);

    // 2. Command that expires WHILE confirmAsk is pending fails closed even if confirmAsk resolves true
    for (const h of handlers) {
      h({
        event: 'phone.command',
        commandId: 'cmd_mid_expired',
        deviceId: 'dev_exp_1',
        command: 'camera',
        expiresAtMs: now + 5_000,
      });
    }
    await Promise.resolve();
    now += 10_000;
    confirmResolver?.(true);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(cameraCalls).toBe(0);
    const midExpReport = reported.find((r) => r.params['commandId'] === 'cmd_mid_expired');
    expect(midExpReport?.params['ok']).toBe(false);
    expect(String(midExpReport?.params['error'] ?? '')).toMatch(/expired/i);

    // 3. Grant changed to 'deny' WHILE confirmAsk is pending fails closed even if confirmAsk resolves true
    for (const h of handlers) {
      h({
        event: 'phone.command',
        commandId: 'cmd_revoked_in_ask',
        deviceId: 'dev_exp_1',
        command: 'camera',
        expiresAtMs: now + 60_000,
      });
    }
    await Promise.resolve();
    executor.setGrant('camera', 'deny');
    confirmResolver?.(true);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(cameraCalls).toBe(0);
    const revokedReport = reported.find((r) => r.params['commandId'] === 'cmd_revoked_in_ask');
    expect(revokedReport?.params['ok']).toBe(false);
    expect(String(revokedReport?.params['error'] ?? '')).toMatch(/denied/i);

    detach();
  });
});
