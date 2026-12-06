# Android integration

This repo publishes TypeScript packages, but Android companion teams can still use the same GoodVibes platform contracts directly from Kotlin.

Use this guide when you are building:
- a native Kotlin Android app
- an Android service or worker
- an Android client that needs direct operator, peer, telemetry, or runtime-event access

The source of truth for Android companion integrations in this repo is:
- the [companion wire protocol](./companion-wire-protocol.md), which documents the shared auth, WebSocket, and method-call contract for native clients
- the contract artifacts `packages/engine/contracts/artifacts/operator-contract.json` and `peer-contract.json` (also published on the `@goodvibes/engine/platform/contracts/operator-contract.json` and `@goodvibes/engine/platform/contracts/peer-contract.json` subpaths)
- the surface references: [surfaces.md](./surfaces.md), [exports.md](./exports.md), [public-surface.md](./public-surface.md), [packages.md](./packages.md)
- the generated API reference docs ([operator](./reference-operator.md), [peer](./reference-peer.md), [runtime events](./reference-runtime-events.md))
- the Kotlin example in [android-kotlin-quickstart.kt](../examples/android-kotlin-quickstart.kt)

## Installation

Native Android apps consume the JSON contracts directly from a release-tag checkout of this repository (`packages/engine/contracts/artifacts/*.json`, or via a `"@goodvibes/engine": "workspace:*"` dependency inside the workspace) rather than from npm (npm publishing is opt-in via `PUBLISH_NPM=true`). See [Getting started](./getting-started.md#install) and the [entry point guide](./packages.md) for the install matrix. Pin to the platform release tag whose contracts you target.

## Connecting

- **Auth:** bearer token (`Authorization: Bearer <token>`); `POST /login` mints one and `GET /api/control-plane/auth` verifies the current principal.
- **Realtime transport:** WebSocket at `/api/control-plane/ws?domains=<comma-joined>&clientKind=web`. The daemon authenticates the upgrade request itself, the same `Authorization: Bearer <token>` header (or an already-authenticated cookie session) required on every other route, and refuses the handshake with 401 before any frames are exchanged if it is missing. Once connected, send a `{ "type": "auth", "token": "<token>", "domains": ["<domain>"] }` frame to attach or rotate the token on the open connection and to change subscribed domains without reconnecting.
- **Method calls:** over HTTP. Invoke with `POST /api/control-plane/methods/{method}/invoke`. List the catalog with `GET /api/control-plane/methods`.

See the [companion wire protocol](./companion-wire-protocol.md) for the full reference (URL upgrade rules, optional trace headers, method-catalog endpoints, and contract artifacts).

## Android app guidance

- store tokens in Android Keystore-backed secure storage
- use WebSocket for live runtime events and status panes
- reconnect on foreground/resume and network transitions
- treat HTTP APIs as the source for snapshots and mutation calls
- treat WebSocket events as the source for live updates
- use the TypeScript platform only when your Android app is actually React Native or Expo based

## Kotlin example

See [android-kotlin-quickstart.kt](../examples/android-kotlin-quickstart.kt) for a concrete OkHttp-based example.

## If you are using React Native on Android

Use [react-native-integration.md](./react-native-integration.md) or [expo-integration.md](./expo-integration.md) instead of writing the protocol layer yourself.
