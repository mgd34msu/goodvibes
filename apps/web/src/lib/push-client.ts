import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { safeBase64UrlToUint8Array } from './file-bytes.ts';
import {
  PUSH_DEVICE_ID_KEY,
  PUSH_ENDPOINT_KEY,
  PUSH_OWNER_SCOPE_KEY,
  getPushOwnerScope,
  isPushOwnedByClient,
  resolvePushHostScope,
} from './push-scope.ts';
import {
  safeGetLocalStorage,
  safeRemoveLocalStorage,
  safeSetLocalStorage,
} from './safe-browser.ts';
import { isStepUpRequiredError, unwrapStepUpRawClient } from './step-up-rpc.ts';

export {
  PUSH_DEVICE_ID_KEY,
  PUSH_ENDPOINT_KEY,
  PUSH_OWNER_SCOPE_KEY,
  getPushOwnerScope,
  isPushOwnedByClient,
  resolvePushHostScope,
};

export interface BrowserPushState {
  readonly supported: boolean;
  readonly secureContext: boolean;
  readonly permission: NotificationPermission | 'unsupported';
  readonly subscribed: boolean;
  readonly endpoint?: string | undefined;
  readonly ownedByOtherHost?: boolean | undefined;
  readonly ownerScope?: string | undefined;
}

export interface SubscribeDevicePushOptions {
  readonly forceTakeover?: boolean | undefined;
}

export interface PushHostReconcileOptions {
  readonly envId?: string | undefined;
}

function pushDeviceIdStorageKey(scope: string | null): string {
  return scope ? `${PUSH_DEVICE_ID_KEY}:${scope}` : PUSH_DEVICE_ID_KEY;
}

function pushEndpointStorageKey(scope: string | null): string {
  return scope ? `${PUSH_ENDPOINT_KEY}:${scope}` : PUSH_ENDPOINT_KEY;
}

export function getSavedPushDeviceId(
  clientOrScope?: Pick<GoodVibesClient, 'getActiveRoute'> | string | null,
): string {
  const scope = resolvePushHostScope(clientOrScope);
  if (!scope) {
    return safeGetLocalStorage(PUSH_DEVICE_ID_KEY) ?? '';
  }
  const scoped = safeGetLocalStorage(pushDeviceIdStorageKey(scope));
  if (scoped) return scoped;
  const ownerScope = safeGetLocalStorage(PUSH_OWNER_SCOPE_KEY);
  if (ownerScope === scope) {
    return safeGetLocalStorage(PUSH_DEVICE_ID_KEY) ?? '';
  }
  return '';
}

export function savePushDeviceId(
  deviceId: string,
  clientOrScope?: Pick<GoodVibesClient, 'getActiveRoute'> | string | null,
): void {
  const scope = resolvePushHostScope(clientOrScope);
  const key = pushDeviceIdStorageKey(scope);
  if (deviceId) safeSetLocalStorage(key, deviceId);
  else safeRemoveLocalStorage(key);
}

/**
 * Persist non-secret push resubscription metadata (`deviceId`, `endpoint`, same-origin `hostScope`)
 * to the active Service Worker so background `pushsubscriptionchange` events can re-register with
 * the same-origin daemon using the browser's HttpOnly session cookie even when no window is open.
 * Never transmits or persists bearer tokens or secrets.
 */
export async function syncPushMetadataToServiceWorker(
  meta: {
    readonly deviceId: string;
    readonly endpoint: string;
    readonly hostScope: string | null;
  } | null,
): Promise<void> {
  if (typeof window === 'undefined' || typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    return;
  }
  try {
    const reg = await navigator.serviceWorker.ready;
    const worker = reg.active ?? navigator.serviceWorker.controller;
    if (!worker || typeof worker.postMessage !== 'function') return;
    if (!meta) {
      worker.postMessage({ type: 'goodvibes-push-meta-clear' });
      return;
    }
    const pageOrigin = window.location?.origin;
    const effectiveScope = meta.hostScope ?? pageOrigin ?? null;
    if (!pageOrigin || !effectiveScope || effectiveScope !== pageOrigin) {
      return;
    }
    worker.postMessage({
      type: 'goodvibes-push-meta-sync',
      deviceId: meta.deviceId,
      endpoint: meta.endpoint,
      hostScope: effectiveScope,
    });
  } catch {
    // Best-effort SW metadata sync
  }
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

export async function inspectBrowserPushState(
  clientOrScope?: Pick<GoodVibesClient, 'getActiveRoute'> | string | null,
): Promise<BrowserPushState> {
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
    const scope = resolvePushHostScope(clientOrScope);
    const ownerScope = getPushOwnerScope();
    const ownedByOtherHost = Boolean(sub && scope && ownerScope && ownerScope !== scope);
    if (ownedByOtherHost) {
      return {
        supported,
        secureContext,
        permission,
        subscribed: false,
        ownedByOtherHost: true,
        ...(ownerScope ? { ownerScope } : {}),
      };
    }
    // An address that GoodVibes was not told of yet gets nothing
    const knownEndpoint = safeGetLocalStorage(pushEndpointStorageKey(scope));
    return {
      supported,
      secureContext,
      permission,
      subscribed: Boolean(sub) && (!knownEndpoint || knownEndpoint === sub?.endpoint),
      ...(sub?.endpoint ? { endpoint: sub.endpoint } : {}),
      ...(ownerScope ? { ownerScope } : {}),
    };
  } catch {
    return { supported, secureContext, permission, subscribed: false };
  }
}

export async function subscribeDevicePush(
  client: GoodVibesClient,
  deviceId: string,
  options?: SubscribeDevicePushOptions,
): Promise<{ readonly endpoint: string; readonly rotated: boolean }> {
  if (typeof window === 'undefined' || !window.isSecureContext) {
    throw new Error('Notifications need an address that begins with https://, such as the one from Tailscale or Cloudflare Tunnel.');
  }
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator) || !('PushManager' in window)) {
    throw new Error("This browser can't receive notifications while GoodVibes is closed.");
  }
  if (!deviceId.trim()) {
    throw new Error('Pair this device first, so that the computer knows where to send notifications.');
  }

  const scope = resolvePushHostScope(client);
  const ownerScope = getPushOwnerScope();
  const ownedByOtherHost = Boolean(scope && ownerScope && ownerScope !== scope);
  const reg = await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();

  if (sub && ownedByOtherHost && !options?.forceTakeover) {
    throw new Error(
      `This browser gets its notifications from another computer (${ownerScope}). Only one at a time can send them.`,
    );
  }

  const perm = await Notification.requestPermission();
  if (perm !== 'granted') {
    throw new Error("This browser doesn't let GoodVibes show notifications. Allow them in its settings for this page.");
  }

  const vapid = await client.call<{ publicKeyBase64Url: string }>('remote.vapidKey', {});
  const vapidBytes = safeBase64UrlToUint8Array(vapid.publicKeyBase64Url);
  if (!vapidBytes || vapidBytes.length === 0) {
    throw new Error("The key for notifications that this computer sent can't be read.");
  }

  const deviceIdKey = pushDeviceIdStorageKey(scope);
  const endpointKey = pushEndpointStorageKey(scope);
  const savedEndpoint = safeGetLocalStorage(endpointKey);
  const savedDeviceId = getSavedPushDeviceId(client);
  const priorSubEndpoint = ownedByOtherHost ? undefined : sub?.endpoint;
  let rotated = false;
  let unsubscribedPriorSub = false;

  if (sub && (ownedByOtherHost || !applicationServerKeysEqual(sub.options?.applicationServerKey, vapidBytes))) {
    await sub.unsubscribe().catch(() => {});
    sub = null;
    rotated = true;
    unsubscribedPriorSub = true;
    if (ownedByOtherHost) {
      safeRemoveLocalStorage(PUSH_OWNER_SCOPE_KEY);
    }
  }

  const subscribe = async (): Promise<PushSubscription> => {
    try {
      return await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: vapidBytes,
      });
    } catch (err) {
      if (unsubscribedPriorSub) {
        safeRemoveLocalStorage(PUSH_OWNER_SCOPE_KEY);
      }
      throw err;
    }
  };
  const register = (of: PushSubscription): Promise<{ readonly isNew?: boolean } | undefined> => {
    const { p256dh, auth } = of.toJSON().keys ?? {};
    return client.call<{ readonly isNew?: boolean } | undefined>('remote.registerPush', {
      deviceId,
      endpoint: of.endpoint,
      ...(p256dh && p256dh.length >= 16 ? { p256dh } : {}),
      ...(auth && auth.length >= 8 ? { auth } : {}),
    });
  };
  sub ??= await subscribe();

  try {
    const wasKnownThere = savedEndpoint === sub.endpoint && savedDeviceId === deviceId;
    // The computer had forgotten this address, as nothing arrives there any more: only a new one helps.
    if ((await register(sub))?.isNew && wasKnownThere) {
      await sub.unsubscribe().catch(() => {});
      rotated = true;
      unsubscribedPriorSub = true;
      sub = await subscribe();
      await register(sub);
    }
  } catch (err) {
    // If registration on the new host failed after rotating/replacing a browser subscription,
    // clean up the orphaned subscription so PUSH_OWNER_SCOPE_KEY never misreports ownership.
    if (unsubscribedPriorSub) {
      await sub.unsubscribe().catch(() => {});
      safeRemoveLocalStorage(PUSH_OWNER_SCOPE_KEY);
    }
    throw err;
  }

  safeSetLocalStorage(deviceIdKey, deviceId);
  safeSetLocalStorage(endpointKey, sub.endpoint);
  if (scope) {
    safeSetLocalStorage(PUSH_OWNER_SCOPE_KEY, scope);
  }
  await syncPushMetadataToServiceWorker({ deviceId, endpoint: sub.endpoint, hostScope: scope });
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
  const scope = resolvePushHostScope(client);
  const endpointKey = pushEndpointStorageKey(scope);
  const ownerScope = safeGetLocalStorage(PUSH_OWNER_SCOPE_KEY);
  const ownsBrowserSub = !scope || !ownerScope || ownerScope === scope;
  const savedEndpoint = safeGetLocalStorage(endpointKey)
    ?? (ownsBrowserSub ? safeGetLocalStorage(PUSH_ENDPOINT_KEY) : null);
  const targetDeviceId = deviceId?.trim() || getSavedPushDeviceId(client);
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    if (client && targetDeviceId && savedEndpoint) {
      await client.call('remote.unregisterPush', { deviceId: targetDeviceId, endpoint: savedEndpoint }).catch(() => {});
    }
    safeRemoveLocalStorage(endpointKey);
    if (ownsBrowserSub) {
      safeRemoveLocalStorage(PUSH_OWNER_SCOPE_KEY);
    }
    return false;
  }
  try {
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription();
    const endpointToRemove = (ownsBrowserSub ? sub?.endpoint : undefined) ?? savedEndpoint;
    const unsubbed = ownsBrowserSub && sub ? await sub.unsubscribe() : false;
    if (client && targetDeviceId && endpointToRemove) {
      await client.call('remote.unregisterPush', { deviceId: targetDeviceId, endpoint: endpointToRemove }).catch(() => {});
    }
    safeRemoveLocalStorage(endpointKey);
    if (ownsBrowserSub) {
      safeRemoveLocalStorage(PUSH_OWNER_SCOPE_KEY);
      await syncPushMetadataToServiceWorker(null);
    }
    return unsubbed;
  } catch {
    return false;
  }
}

export async function sendTestPush(client: GoodVibesClient, deviceId: string): Promise<void> {
  if (!deviceId.trim()) {
    throw new Error('Pair this device first, so that the computer knows where to send notifications.');
  }
  const { sent } = await client.call<{ readonly sent: number }>('remote.dispatchPush', {
    deviceId,
    title: 'A test from GoodVibes',
    body: 'Notifications reach this device.',
  });
  if (sent === 0) throw new Error('Nothing arrives at this browser\'s address for notifications any more. Press "Set them up again", and it gets a new one.');
}

/**
 * Called on app open / daemon reconnect to heal any push endpoint or VAPID key rotation
 * that happened while the app was closed. Never prompts for permissions, and never runs
 * against secondary cluster peers or non-owning daemons (which would destroy the primary
 * daemon's active browser PushSubscription via `sub.unsubscribe()`). Runs by itself, so it never
 * asks for the passkey; it rejects when only that is missing to register this browser again.
 */
export async function reconcilePushSubscriptionOnOpen(
  askingClient: GoodVibesClient,
  opts?: PushHostReconcileOptions,
): Promise<'noop' | 'reconciled' | 'rotated'> {
  const client = unwrapStepUpRawClient(askingClient);
  if (typeof window === 'undefined' || !window.isSecureContext) return 'noop';
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator) || !('PushManager' in window)) return 'noop';
  if (typeof Notification !== 'undefined' && Notification.permission !== 'granted') return 'noop';

  const scope = resolvePushHostScope(client);
  const ownerScope = safeGetLocalStorage(PUSH_OWNER_SCOPE_KEY);
  if (ownerScope) {
    // Once push ownership is explicitly scoped (including after `forceTakeover` to a
    // secondary host), ONLY the owning host reconciles and rotates the subscription.
    if (!scope || ownerScope !== scope) {
      return 'noop';
    }
  } else if (opts?.envId !== undefined && opts.envId !== 'default') {
    return 'noop';
  }

  const allowLegacyMigration = !ownerScope && (opts?.envId === undefined || opts.envId === 'default');
  const deviceId = getSavedPushDeviceId(client)
    || (allowLegacyMigration ? (safeGetLocalStorage(PUSH_DEVICE_ID_KEY) ?? '') : '');
  if (!deviceId) return 'noop';

  try {
    const reg = await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if (!sub) return 'noop';

    const vapid = await client.call<{ publicKeyBase64Url: string }>('remote.vapidKey', {});
    const vapidBytes = safeBase64UrlToUint8Array(vapid.publicKeyBase64Url);
    if (!vapidBytes) return 'noop';

    const endpointKey = pushEndpointStorageKey(scope);
    const lastEndpoint = safeGetLocalStorage(endpointKey)
      ?? (allowLegacyMigration ? safeGetLocalStorage(PUSH_ENDPOINT_KEY) : null);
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

    if (scope) {
      safeSetLocalStorage(pushDeviceIdStorageKey(scope), deviceId);
      safeSetLocalStorage(PUSH_OWNER_SCOPE_KEY, scope);
    }

    if (!rotated && lastEndpoint === sub.endpoint) {
      if (scope && !safeGetLocalStorage(endpointKey)) {
        safeSetLocalStorage(endpointKey, sub.endpoint);
      }
      await syncPushMetadataToServiceWorker({ deviceId, endpoint: sub.endpoint, hostScope: scope });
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
    safeSetLocalStorage(endpointKey, sub.endpoint);
    await syncPushMetadataToServiceWorker({ deviceId, endpoint: sub.endpoint, hostScope: scope });
    await unregisterStalePushEndpoints(client, deviceId, sub.endpoint, [
      lastEndpoint,
      priorSubEndpoint,
    ]);
    return rotated ? 'rotated' : 'reconciled';
  } catch (err) {
    if (isStepUpRequiredError(err)) throw err;
    return 'noop';
  }
}

/**
 * Reconciles a live Service Worker `pushsubscriptionchange` rotation: registers the new endpoint,
 * persists it, and removes the prior stale endpoint from the owning daemon. Like the one above, it
 * never asks for the passkey.
 */
export async function syncPushSubscriptionChange(
  askingClient: GoodVibesClient,
  subscription: {
    readonly endpoint?: string;
    readonly keys?: { readonly p256dh?: string; readonly auth?: string };
  } | null | undefined,
  opts?: PushHostReconcileOptions,
): Promise<boolean> {
  const client = unwrapStepUpRawClient(askingClient);
  const newEndpoint = subscription?.endpoint;
  if (!newEndpoint) return false;

  const scope = resolvePushHostScope(client);
  const ownerScope = safeGetLocalStorage(PUSH_OWNER_SCOPE_KEY);
  if (ownerScope) {
    if (!scope || ownerScope !== scope) {
      return false;
    }
  } else if (opts?.envId !== undefined && opts.envId !== 'default') {
    return false;
  }

  const allowLegacyMigration = !ownerScope && (opts?.envId === undefined || opts.envId === 'default');
  const deviceId = getSavedPushDeviceId(client)
    || (allowLegacyMigration ? (safeGetLocalStorage(PUSH_DEVICE_ID_KEY) ?? '') : '');
  if (!deviceId) return false;

  const endpointKey = pushEndpointStorageKey(scope);
  const previousEndpoint = safeGetLocalStorage(endpointKey)
    ?? (allowLegacyMigration ? safeGetLocalStorage(PUSH_ENDPOINT_KEY) : null);
  const p256dh = subscription.keys?.p256dh;
  const auth = subscription.keys?.auth;
  await client.call('remote.registerPush', {
    deviceId,
    endpoint: newEndpoint,
    ...(p256dh && p256dh.length >= 16 ? { p256dh } : {}),
    ...(auth && auth.length >= 8 ? { auth } : {}),
  });
  if (scope) {
    safeSetLocalStorage(pushDeviceIdStorageKey(scope), deviceId);
    safeSetLocalStorage(PUSH_OWNER_SCOPE_KEY, scope);
  }
  safeSetLocalStorage(endpointKey, newEndpoint);
  await syncPushMetadataToServiceWorker({ deviceId, endpoint: newEndpoint, hostScope: scope });
  await unregisterStalePushEndpoints(client, deviceId, newEndpoint, [previousEndpoint]);
  return true;
}
