import type { GoodVibesClient } from '@goodvibes/client-runtime';
import {
  safeBase64UrlToUint8Array,
  safeGetLocalStorage,
  safeRemoveLocalStorage,
  safeSetLocalStorage,
} from './safe-browser.ts';

export const PUSH_DEVICE_ID_KEY = 'gv_push_device_id';
export const PUSH_ENDPOINT_KEY = 'gv_push_last_endpoint';

export interface BrowserPushState {
  readonly supported: boolean;
  readonly secureContext: boolean;
  readonly permission: NotificationPermission | 'unsupported';
  readonly subscribed: boolean;
  readonly endpoint?: string | undefined;
}

export function getSavedPushDeviceId(): string {
  return safeGetLocalStorage(PUSH_DEVICE_ID_KEY) ?? '';
}

export function savePushDeviceId(deviceId: string): void {
  if (deviceId) safeSetLocalStorage(PUSH_DEVICE_ID_KEY, deviceId);
  else safeRemoveLocalStorage(PUSH_DEVICE_ID_KEY);
}

async function unregisterStalePushEndpoints(
  client: GoodVibesClient,
  deviceId: string,
  newEndpoint: string,
  candidates: readonly (string | null | undefined)[],
): Promise<void> {
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (!candidate || candidate === newEndpoint || seen.has(candidate)) continue;
    seen.add(candidate);
    await client.call('remote.unregisterPush', { deviceId, endpoint: candidate }).catch(() => {});
  }
}

/** Byte-for-byte comparison between an existing PushSubscription applicationServerKey and a VAPID key. */
export function applicationServerKeysEqual(
  existingKey: ArrayBuffer | null | undefined,
  expectedKey: Uint8Array,
): boolean {
  if (!existingKey) return false;
  const current = new Uint8Array(existingKey);
  if (current.length !== expectedKey.length) return false;
  for (let i = 0; i < current.length; i += 1) {
    if (current[i] !== expectedKey[i]) return false;
  }
  return true;
}

export async function inspectBrowserPushState(): Promise<BrowserPushState> {
  const secureContext = typeof window !== 'undefined' && Boolean(window.isSecureContext);
  const supported =
    typeof navigator !== 'undefined' &&
    'serviceWorker' in navigator &&
    typeof window !== 'undefined' &&
    'PushManager' in window;
  const permission: NotificationPermission | 'unsupported' =
    typeof Notification !== 'undefined' ? Notification.permission : 'unsupported';

  if (!supported || !secureContext) {
    return { supported, secureContext, permission, subscribed: false };
  }

  try {
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription();
    return {
      supported,
      secureContext,
      permission,
      subscribed: Boolean(sub),
      ...(sub?.endpoint ? { endpoint: sub.endpoint } : {}),
    };
  } catch {
    return { supported, secureContext, permission, subscribed: false };
  }
}

export async function subscribeDevicePush(
  client: GoodVibesClient,
  deviceId: string,
): Promise<{ readonly endpoint: string; readonly rotated: boolean }> {
  if (typeof window === 'undefined' || !window.isSecureContext) {
    throw new Error('Web Push requires a secure context (HTTPS or localhost).');
  }
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator) || !('PushManager' in window)) {
    throw new Error('This browser does not support Service Worker Web Push.');
  }
  if (!deviceId.trim()) {
    throw new Error('Select or pair a device before enabling Web Push.');
  }

  const perm = await Notification.requestPermission();
  if (perm !== 'granted') {
    throw new Error('Notification permission was not granted.');
  }

  const vapid = await client.call<{ publicKeyBase64Url: string }>('remote.vapidKey', {});
  const vapidBytes = safeBase64UrlToUint8Array(vapid.publicKeyBase64Url);
  if (!vapidBytes || vapidBytes.length === 0) {
    throw new Error('Daemon returned an invalid VAPID public key.');
  }

  const savedEndpoint = safeGetLocalStorage(PUSH_ENDPOINT_KEY);
  const savedDeviceId = getSavedPushDeviceId();
  const reg = await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  const priorSubEndpoint = sub?.endpoint;
  let rotated = false;

  if (sub && !applicationServerKeysEqual(sub.options?.applicationServerKey, vapidBytes)) {
    await sub.unsubscribe().catch(() => {});
    sub = null;
    rotated = true;
  }

  if (!sub) {
    sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: vapidBytes,
    });
  }

  const json = sub.toJSON();
  const p256dh = json.keys?.['p256dh'];
  const auth = json.keys?.['auth'];

  await client.call('remote.registerPush', {
    deviceId,
    endpoint: sub.endpoint,
    ...(p256dh && p256dh.length >= 16 ? { p256dh } : {}),
    ...(auth && auth.length >= 8 ? { auth } : {}),
  });

  safeSetLocalStorage(PUSH_DEVICE_ID_KEY, deviceId);
  safeSetLocalStorage(PUSH_ENDPOINT_KEY, sub.endpoint);
  await unregisterStalePushEndpoints(client, deviceId, sub.endpoint, [
    priorSubEndpoint,
    !savedDeviceId || savedDeviceId === deviceId ? savedEndpoint : null,
  ]);
  return { endpoint: sub.endpoint, rotated };
}

export async function unsubscribeDevicePush(
  client?: GoodVibesClient | null,
  deviceId?: string | null,
): Promise<boolean> {
  const savedEndpoint = safeGetLocalStorage(PUSH_ENDPOINT_KEY);
  const targetDeviceId = deviceId?.trim() || getSavedPushDeviceId();
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    if (client && targetDeviceId && savedEndpoint) {
      await client.call('remote.unregisterPush', { deviceId: targetDeviceId, endpoint: savedEndpoint }).catch(() => {});
    }
    safeRemoveLocalStorage(PUSH_ENDPOINT_KEY);
    return false;
  }
  try {
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription();
    const endpointToRemove = sub?.endpoint ?? savedEndpoint;
    const unsubbed = sub ? await sub.unsubscribe() : false;
    if (client && targetDeviceId && endpointToRemove) {
      await client.call('remote.unregisterPush', { deviceId: targetDeviceId, endpoint: endpointToRemove }).catch(() => {});
    }
    safeRemoveLocalStorage(PUSH_ENDPOINT_KEY);
    return unsubbed;
  } catch {
    return false;
  }
}

export async function sendTestPush(client: GoodVibesClient, deviceId: string): Promise<void> {
  if (!deviceId.trim()) {
    throw new Error('Select a paired device to send a test notification.');
  }
  await client.call('remote.dispatchPush', {
    deviceId,
    title: 'GoodVibes Test Notification',
    body: 'Web Push delivery is active and verified for this device.',
  });
}

/**
 * Called on app open / daemon reconnect to heal any push endpoint or VAPID key rotation
 * that happened while the app was closed. Never prompts for permissions.
 */
export async function reconcilePushSubscriptionOnOpen(client: GoodVibesClient): Promise<'noop' | 'reconciled' | 'rotated'> {
  if (typeof window === 'undefined' || !window.isSecureContext) return 'noop';
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator) || !('PushManager' in window)) return 'noop';
  if (typeof Notification !== 'undefined' && Notification.permission !== 'granted') return 'noop';

  const deviceId = getSavedPushDeviceId();
  if (!deviceId) return 'noop';

  try {
    const reg = await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if (!sub) return 'noop';

    const vapid = await client.call<{ publicKeyBase64Url: string }>('remote.vapidKey', {});
    const vapidBytes = safeBase64UrlToUint8Array(vapid.publicKeyBase64Url);
    if (!vapidBytes) return 'noop';

    const lastEndpoint = safeGetLocalStorage(PUSH_ENDPOINT_KEY);
    const priorSubEndpoint = sub.endpoint;
    let rotated = false;
    if (!applicationServerKeysEqual(sub.options?.applicationServerKey, vapidBytes)) {
      await sub.unsubscribe().catch(() => {});
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: vapidBytes,
      });
      rotated = true;
    }

    if (!rotated && lastEndpoint === sub.endpoint) {
      return 'noop';
    }

    const json = sub.toJSON();
    const p256dh = json.keys?.['p256dh'];
    const auth = json.keys?.['auth'];
    await client.call('remote.registerPush', {
      deviceId,
      endpoint: sub.endpoint,
      ...(p256dh && p256dh.length >= 16 ? { p256dh } : {}),
      ...(auth && auth.length >= 8 ? { auth } : {}),
    });
    safeSetLocalStorage(PUSH_ENDPOINT_KEY, sub.endpoint);
    await unregisterStalePushEndpoints(client, deviceId, sub.endpoint, [
      lastEndpoint,
      priorSubEndpoint,
    ]);
    return rotated ? 'rotated' : 'reconciled';
  } catch {
    return 'noop';
  }
}

/**
 * Reconciles a live Service Worker `pushsubscriptionchange` rotation: registers the new endpoint,
 * persists it, and removes the prior stale endpoint from the daemon.
 */
export async function syncPushSubscriptionChange(
  client: GoodVibesClient,
  subscription: {
    readonly endpoint?: string;
    readonly keys?: { readonly p256dh?: string; readonly auth?: string };
  } | null | undefined,
): Promise<boolean> {
  const newEndpoint = subscription?.endpoint;
  const deviceId = getSavedPushDeviceId();
  if (!deviceId || !newEndpoint) return false;

  const previousEndpoint = safeGetLocalStorage(PUSH_ENDPOINT_KEY);
  const p256dh = subscription.keys?.p256dh;
  const auth = subscription.keys?.auth;
  await client.call('remote.registerPush', {
    deviceId,
    endpoint: newEndpoint,
    ...(p256dh && p256dh.length >= 16 ? { p256dh } : {}),
    ...(auth && auth.length >= 8 ? { auth } : {}),
  });
  safeSetLocalStorage(PUSH_ENDPOINT_KEY, newEndpoint);
  await unregisterStalePushEndpoints(client, deviceId, newEndpoint, [previousEndpoint]);
  return true;
}
