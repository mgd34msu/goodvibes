import type {
  MobilePushRegistration,
  MobilePushRegistrationResult,
  PushPlatform,
} from '@goodvibes/client-runtime';

export const DEFAULT_APNS_TOPIC = 'com.goodvibes.mobile';

export interface MobilePushRpcClient {
  call<TResult = unknown>(method: string, params?: unknown): Promise<TResult>;
}

export interface RegisterMobilePushInput {
  readonly deviceId: string;
  readonly platform: PushPlatform;
  readonly deviceToken: string;
  readonly topic?: string | undefined;
  readonly endpoint?: string | undefined;
  readonly p256dh?: string | undefined;
  readonly auth?: string | undefined;
}

export interface RemoteRegisterPushPayload {
  readonly deviceId: string;
  readonly platform: PushPlatform;
  readonly deviceToken: string;
  readonly topic?: string | undefined;
  readonly endpoint?: string | undefined;
  readonly p256dh?: string | undefined;
  readonly auth?: string | undefined;
}

export interface UnregisterMobilePushInput {
  readonly deviceId: string;
  readonly endpoint?: string | undefined;
}

/**
 * Validate and format the RPC payload for `remote.registerPush` using native
 * APNs / FCM device token fields (`platform`, `deviceToken`, `topic`).
 */
export function formatMobilePushRegistrationPayload(
  input: RegisterMobilePushInput,
): RemoteRegisterPushPayload {
  const deviceId = input.deviceId.trim();
  if (!deviceId) {
    throw new Error('deviceId is required for push registration');
  }
  if (input.platform !== 'apns' && input.platform !== 'fcm') {
    throw new Error(`Unsupported push platform "${String(input.platform)}"; expected "apns" or "fcm"`);
  }
  const deviceToken = input.deviceToken.trim();
  if (!deviceToken) {
    throw new Error('deviceToken is required for push registration');
  }
  if (/\s/.test(deviceToken)) {
    throw new Error('deviceToken must not contain whitespace');
  }

  const rawTopic = input.topic?.trim();
  const topic = rawTopic && rawTopic.length > 0
    ? rawTopic
    : input.platform === 'apns'
      ? DEFAULT_APNS_TOPIC
      : undefined;

  const endpoint = input.endpoint?.trim();
  if (endpoint && !endpoint.startsWith('https://')) {
    throw new Error('Push gateway endpoint must use https://');
  }

  const p256dh = input.p256dh?.trim();
  const auth = input.auth?.trim();
  if ((p256dh && !auth) || (!p256dh && auth)) {
    throw new Error('Push encryption keys p256dh and auth must be supplied together');
  }

  return {
    deviceId,
    platform: input.platform,
    deviceToken,
    ...(topic ? { topic } : {}),
    ...(endpoint ? { endpoint } : {}),
    ...(p256dh ? { p256dh } : {}),
    ...(auth ? { auth } : {}),
  };
}

/**
 * Register an APNs or FCM device token with the paired daemon via `remote.registerPush`.
 */
export async function registerMobilePushToken(
  client: MobilePushRpcClient,
  input: RegisterMobilePushInput,
): Promise<MobilePushRegistrationResult> {
  const payload = formatMobilePushRegistrationPayload(input);
  const response = await client.call<unknown>('remote.registerPush', payload);
  let registeredAt: number | undefined;
  if (typeof response === 'object' && response !== null && !Array.isArray(response)) {
    const rec = response as Record<string, unknown>;
    if (typeof rec['createdAt'] === 'number' && Number.isFinite(rec['createdAt'])) {
      registeredAt = rec['createdAt'];
    } else if (typeof rec['registeredAt'] === 'number' && Number.isFinite(rec['registeredAt'])) {
      registeredAt = rec['registeredAt'];
    }
  }
  return {
    ok: true,
    platform: payload.platform,
    deviceToken: payload.deviceToken,
    ...(payload.topic ? { topic: payload.topic } : {}),
    ...(registeredAt !== undefined ? { registeredAt } : {}),
  };
}

/**
 * Create a `MobilePlatformAdapter['registerPushToken']` callback bound to a client and deviceId.
 */
export function createPushTokenRegistrar(
  client: MobilePushRpcClient,
  defaultDeviceId: string,
): (registration: MobilePushRegistration) => Promise<MobilePushRegistrationResult> {
  return (registration) => registerMobilePushToken(client, {
    deviceId: registration.deviceId?.trim() || defaultDeviceId,
    platform: registration.platform,
    deviceToken: registration.deviceToken,
    ...(registration.topic ? { topic: registration.topic } : {}),
  });
}

/**
 * Unregister a device push subscription via `remote.unregisterPush`.
 */
export async function unregisterMobilePushToken(
  client: MobilePushRpcClient,
  input: UnregisterMobilePushInput,
): Promise<{ readonly removed: number }> {
  const deviceId = input.deviceId.trim();
  if (!deviceId) {
    throw new Error('deviceId is required to unregister push notifications');
  }
  const endpoint = input.endpoint?.trim();
  return client.call<{ readonly removed: number }>('remote.unregisterPush', {
    deviceId,
    ...(endpoint ? { endpoint } : {}),
  });
}
