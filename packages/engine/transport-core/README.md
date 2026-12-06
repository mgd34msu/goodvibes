# @goodvibes/engine/transport-core

Public GoodVibes transport-core package for shared transport, event-feed, observer, and middleware primitives.

Most workspace applications depend on `"@goodvibes/engine": "workspace:*"` from a release-tag checkout (npm publishing is opt-in via `PUBLISH_NPM=true`) and import `@goodvibes/engine/platform/transport-core`. These modules are subpath exports of the engine package.

Use this surface only when you are composing your own transport/client abstraction.

Key exports:
- Event envelopes: `createEventEnvelope` (with the `EventEnvelope` / `EventEnvelopeContext` types).
- Client transport: `createClientTransport`, `createDirectClientTransport`.
- Middleware: `composeMiddleware` (with the `TransportMiddleware` / `TransportContext` types).
- Transport error helpers: `transportErrorFromUnknown`, `isAbortError`, `describeUnknownTransportError`.
- Runtime event feeds: `createRuntimeEventFeed`, `createRuntimeEventFeeds`.
- Transport observer: `invokeTransportObserver` (with the `TransportObserver` / `TransportActivityInfo` types), the error-isolated call wrapper behind the platform's pluggable telemetry hooks.
- W3C trace propagation: `injectTraceparent` (sync) and `injectTraceparentAsync` (async). Both first inject GoodVibes's active native W3C trace context (`traceparent`/`tracestate`) with zero external dependencies, falling back to `@opentelemetry/api` (via global `require` in `injectTraceparent`, or dynamic `import` in `injectTraceparentAsync`) only when no native span is active; they become no-ops only when neither a native span nor an active `@opentelemetry/api` span exists.
- Utilities: `createUuidV4`.

A `./relay` subpath (`@goodvibes/engine/transport-core/relay`) exports the runtime-neutral building blocks for the zero-knowledge, self-hostable relay, including ECDH key exchange, AEAD framing, handshake, pairing payload encoding, and the secure channel used by the relay client (`transport-realtime`), the relay server, and daemon-side termination. It is kept out of the main entry point on purpose, so most consumers never pull in the crypto primitives; import it directly only when implementing relay transport or tooling.

```ts
import {
  createEventEnvelope,
  createUuidV4,
} from '@goodvibes/engine/platform/transport-core';

const envelope = createEventEnvelope(
  'TURN_SUBMITTED',
  { turnId: createUuidV4(), prompt: 'Hello' },
  { sessionId: 'sess_abc', source: 'orchestrator' },
);
```

Most consumers should use `@goodvibes/engine/platform`, `@goodvibes/engine/platform/operator`, or `@goodvibes/engine/platform/peer` instead.
