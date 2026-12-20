import type { GoodVibesClientOptions } from './ws-framing.ts';

/**
 * Push notification transport supported by native mobile shells.
 */
export type PushPlatform = 'apns' | 'fcm';

/**
 * Platform-agnostic key-value storage adapter (AsyncStorage, MMKV, Nitro, memory).
 * Supports both synchronous and asynchronous implementations.
 */
export interface KeyValueStorageAdapter {
  get(key: string): Promise<string | null> | string | null;
  set(key: string, value: string): Promise<void> | void;
  remove(key: string): Promise<void> | void;
}

export interface SecureStorageOptions {
  /** Require biometric / device-passcode presence when supported by Keychain / Keystore. */
  readonly requireBiometric?: boolean | undefined;
  /** Keychain/Keystore accessibility group or alias override. */
  readonly service?: string | undefined;
}

/**
 * Hardware-backed secure storage adapter (iOS Keychain, Android Keystore, Expo SecureStore, Nitro).
 */
export interface SecureStorageAdapter {
  readonly isHardwareBacked?: boolean | undefined;
  get(key: string, options?: SecureStorageOptions): Promise<string | null> | string | null;
  set(key: string, value: string, options?: SecureStorageOptions): Promise<void> | void;
  remove(key: string, options?: SecureStorageOptions): Promise<void> | void;
}

export interface MobileWebSocketOptions {
  readonly protocols?: string | readonly string[] | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
}

export type MobileWebSocketFactory = (
  url: string,
  options?: MobileWebSocketOptions,
) => WebSocket;

export interface MobilePushRegistration {
  readonly platform: PushPlatform;
  readonly deviceToken: string;
  readonly topic?: string | undefined;
  readonly deviceId?: string | undefined;
}

export interface MobilePushRegistrationResult {
  readonly ok: boolean;
  readonly platform: PushPlatform;
  readonly deviceToken: string;
  readonly topic?: string | undefined;
  readonly registeredAt?: number | undefined;
}

/**
 * Injectable host platform bridge allowing `@goodvibes/client-runtime` to run
 * identically on React Native, Expo, Hermes, Bun, Node, and browser runtimes
 * with zero DOM dependencies.
 */
export interface MobilePlatformAdapter {
  readonly storage: KeyValueStorageAdapter;
  readonly secureStorage: SecureStorageAdapter;
  readonly createWebSocket: MobileWebSocketFactory;
  readonly registerPushToken: (registration: MobilePushRegistration) => Promise<MobilePushRegistrationResult>;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly webSocketImpl?: typeof WebSocket | undefined;
}

// RFC 6455 WebSocket readyState numeric constants — safe when globalThis.WebSocket is absent.
export const WS_READY_STATE_CONNECTING = 0;
export const WS_READY_STATE_OPEN = 1;
export const WS_READY_STATE_CLOSING = 2;
export const WS_READY_STATE_CLOSED = 3;

/**
 * Return the browser window origin when running inside a DOM-like environment.
 * Returns `undefined` in Node/Bun and in React Native / Hermes where `globalThis.window`
 * aliases `globalThis` without a string `location.origin`.
 */
export function getBrowserOrigin(): string | undefined {
  if (typeof globalThis.window !== 'object' || globalThis.window === null) {
    return undefined;
  }
  const loc = globalThis.window.location as { readonly origin?: unknown } | undefined;
  return typeof loc?.origin === 'string' && loc.origin.length > 0 ? loc.origin : undefined;
}

/**
 * True only when executing inside a browser-like window with a string `location.origin`.
 */
export function hasBrowserWindow(): boolean {
  return getBrowserOrigin() !== undefined;
}

/**
 * Resolve a WebSocket constructor without crashing when `globalThis.WebSocket` is absent.
 */
export function resolveWebSocketCtor(explicit?: typeof WebSocket | undefined): typeof WebSocket {
  if (explicit) return explicit;
  if (typeof globalThis.WebSocket === 'function') return globalThis.WebSocket;
  throw new Error('No WebSocket implementation available in this runtime; provide webSocketImpl or a MobilePlatformAdapter');
}

/**
 * Resolve a `fetch` implementation without crashing when `globalThis.fetch` is absent.
 */
export function resolveFetchImpl(explicit?: typeof fetch | undefined): typeof fetch {
  if (explicit) return explicit;
  if (typeof globalThis.fetch === 'function') return globalThis.fetch;
  throw new Error('No fetch implementation available in this runtime; provide fetchImpl or a MobilePlatformAdapter');
}

/**
 * Convert a `MobilePlatformAdapter` into transport overrides for `GoodVibesClientOptions`.
 */
export function createMobileClientOptions(
  adapter: Pick<MobilePlatformAdapter, 'fetchImpl' | 'webSocketImpl'>,
  overrides?: GoodVibesClientOptions,
): GoodVibesClientOptions {
  const fetchImpl = overrides?.fetchImpl ?? adapter.fetchImpl;
  const webSocketImpl = overrides?.webSocketImpl ?? adapter.webSocketImpl;
  return {
    ...(overrides ?? {}),
    ...(fetchImpl ? { fetchImpl } : {}),
    ...(webSocketImpl ? { webSocketImpl } : {}),
  };
}
