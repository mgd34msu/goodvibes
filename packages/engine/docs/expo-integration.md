# Expo integration

This is the **companion surface** for Expo (Hermes runtime). See [Published Surface Matrix](./surfaces.md).

Expo apps cannot run the full agentic surface (tool execution, LSP, MCP, workflows, daemon HTTP). Those require Bun. This guide covers auth, transport, realtime events, and error handling for the companion surface.

Use `@goodvibes/engine/platform/expo` for Expo-managed React Native apps.

```ts
import { createExpoGoodVibesPlatform } from '@goodvibes/engine/platform/expo';

const platformClient = createExpoGoodVibesPlatform({
  baseUrl: 'https://goodvibes.example.com',
  authToken: token,
});
```

## Installation

`@goodvibes/engine` is not published to npm by default. Build it from a repository checkout at the release tag you target (`bun install && bun run build` at the root) and depend on it as a workspace package:

```json
{
  "dependencies": {
    "@goodvibes/engine": "workspace:*"
  }
}
```

See [Getting it](../README.md#getting-it) and [Getting started](./getting-started.md#install) for workspace setup (or calling the daemon's HTTP/WebSocket API directly without a package). Token persistence uses the optional peer dependency [`expo-secure-store`](https://docs.expo.dev/versions/latest/sdk/securestore/) (`>=13.0.0`); install it only when you use `createExpoSecureTokenStore`.

## Guidance

- prefer bearer tokens for Expo apps
- persist tokens with a secure `tokenStore` (see [Token storage](#token-storage)) rather than rolling a custom adapter
- use `platformClient.realtime.viaWebSocket()` for realtime. The Expo surface is WebSocket-only (no `viaSse()`), so the inherited `sseReconnect` option is a no-op
- reconnect on foreground/resume transitions
- wrap token access in a `tokenStore` or `getAuthToken` so reconnects do not keep stale tokens

## Realtime

The Expo entrypoint wraps the React Native factory, so realtime is WebSocket-only: `platformClient.realtime` exposes `runtime()` and `viaWebSocket()` (there is no `viaSse()`). The factory applies the same defaults, which you can override through `GoodVibesPlatformOptions`:

- `realtime.webSocketReconnect`: `{ enabled: true, baseDelayMs: 500, maxDelayMs: 5000 }`
- `retry` (HTTP): `{ maxAttempts: 3, baseDelayMs: 250, maxDelayMs: 2000 }`
- `realtime.onError`: called when the realtime transport hits an unrecoverable error

The daemon authenticates the WebSocket upgrade request itself. The platform
builds every socket with the current bearer token as an `Authorization` header,
as described in [React Native integration](./react-native-integration.md#realtime);
the Expo runtime's `WebSocket` supports the same headers option.

Scope a feed to a single session with `forSession` (re-exported from `@goodvibes/engine/platform/expo`):

```ts
import { createExpoGoodVibesPlatform, forSession } from '@goodvibes/engine/platform/expo';

const sessionEvents = forSession(platformClient.realtime.runtime(), sessionId);
sessionEvents.agents.on('AGENT_COMPLETED', (event) => console.log(event));
```

## Token storage

Pass a `tokenStore` to persist and rotate the bearer token. `tokenStore` is the highest-precedence auth option. It overrides both `getAuthToken` and the static `authToken`. Use `createExpoSecureTokenStore` (backed by `expo-secure-store`), exported from `@goodvibes/engine/platform/expo`:

```ts
import {
  createExpoGoodVibesPlatform,
  createExpoSecureTokenStore,
} from '@goodvibes/engine/platform/expo';

const platformClient = createExpoGoodVibesPlatform({
  baseUrl: 'https://goodvibes.example.com',
  tokenStore: createExpoSecureTokenStore(),
});
```

## Typical Expo shape

- login or bootstrap the token once
- hydrate the platform from secure storage on app start
- load initial operator snapshots over HTTP
- subscribe to WebSocket runtime events for companion-app updates
- refresh read models after important events or foreground resumes

## Error handling and observability

Error handling (the `GoodVibesError` taxonomy) and observability (`PlatformObserver` and `createConsoleObserver`) are identical to the React Native surface. The Expo factory wraps `createReactNativeGoodVibesPlatform`. See [Error handling](./react-native-integration.md#error-handling) and [Observability](./react-native-integration.md#observability) in the React Native guide.

## Example

See [expo-quickstart.tsx](../examples/expo-quickstart.tsx).
