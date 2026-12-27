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
  throw new Error('No WebSocket implementation available in this runtime; provide webSocketImpl');
}

/**
 * Resolve a `fetch` implementation without crashing when `globalThis.fetch` is absent.
 */
export function resolveFetchImpl(explicit?: typeof fetch | undefined): typeof fetch {
  if (explicit) return explicit;
  if (typeof globalThis.fetch === 'function') return globalThis.fetch;
  throw new Error('No fetch implementation available in this runtime; provide fetchImpl');
}
