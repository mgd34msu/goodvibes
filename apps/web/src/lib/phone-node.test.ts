import { afterEach, describe, expect, test } from 'bun:test';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import {
  PhoneNodeExecutor,
  clearPhoneNodeIdentity,
  loadPhoneNodeIdentity,
  savePhoneNodeIdentity,
  type ExecutedWorkStatus,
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

afterEach(() => {
  if (origWindow === undefined) delete (globalThis as { window?: unknown }).window;
  else (globalThis as { window?: unknown }).window = origWindow;
  if (origNavigator === undefined) delete (globalThis as { navigator?: unknown }).navigator;
  else (globalThis as { navigator?: unknown }).navigator = origNavigator;
  if (origNotification === undefined) delete (globalThis as { Notification?: unknown }).Notification;
  else (globalThis as { Notification?: unknown }).Notification = origNotification;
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
