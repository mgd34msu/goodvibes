# Daemon Embedding

This is the **full surface**. Bun runtime required. See [Runtime surfaces](./surfaces.md).

## What the daemon surface gives you

Use `@goodvibes/engine/platform/daemon` when you want to host GoodVibes daemon routes in another server process, rather than running the standalone `goodvibes-daemon` binary. It gives you:

- **Agent execution and lifecycle management**: creating, running, and tearing down agent turns.
- **Tool execution, LSP integration, and MCP protocol support**: the tool-calling surface an agent turn drives, including language-server-backed tools and MCP server connections.
- **Workflow triggers and runtime automation**: scheduled and event-driven automation that starts sessions without a human present.
- **An HTTP server built on `Bun.serve`** with typed daemon route contracts, so route handlers and their request/response shapes are checked at compile time.
- **File-system state and process spawning**: the daemon's own persisted state and the subprocesses it starts for tools and channels.
- **Full operator control and telemetry surfaces**: the control-plane routes and metrics/tracing endpoints an operator dashboard or CLI drives.
- **Structured daemon error handling** through the `EngineErrorKind` taxonomy described below, so callers branch on an error's kind instead of parsing English messages.

Concretely, the package gives you:
- **typed route-handler contracts**, the request/response shapes each route factory expects and returns;
- **route-group builders**, factories like `createDaemonControlRouteHandlers` that build a set of handlers from your service adapters;
- **route dispatchers**, functions like `dispatchDaemonApiRoutes` that route a request to the right handler for you;
- **shared auth/scope helpers**, for resolving the authenticated principal and checking required scopes;
- **structured daemon error helpers**, for building and summarizing `GoodVibesError`-shaped responses.

## Control and telemetry routes

```ts
import {
  createDaemonControlRouteHandlers,
  createDaemonTelemetryRouteHandlers,
} from '@goodvibes/engine/platform/daemon';
```

## Operator/automation/session/task dispatch

```ts
import { dispatchDaemonApiRoutes } from '@goodvibes/engine/platform/daemon';
```

## Other exported dispatchers

The daemon package (`@goodvibes/engine/platform/daemon`) also exports:

```ts
import {
  dispatchAutomationRoutes,
  dispatchSessionRoutes,
  dispatchTaskRoutes,
  dispatchOperatorRoutes,
  dispatchRemoteRoutes,
} from '@goodvibes/engine/platform/daemon';
```

Other route categories (channel, integration, system, knowledge, media) are host-owned
composition points. Import the exported subsystem routes and services from their
explicit public subpaths rather than through a catch-all platform barrel.

## Host responsibility

For a complete in-process server, use `await bootDaemon(options)` or
`await DaemonServer.create(config)`. These prepare the configured project before
constructing native work services. The synchronous `new DaemonServer(config)`
entry point requires an already prepared project context or an existing
`runtimeServices` graph. Direct runtime embedders call
`await prepareConfiguredProjectContext(configManager, workingDirectory,
'knowledge-wiki.sqlite', { activate: true })` before `composeRuntimeServices`
(or `createRuntimeServices`, its embedded choices).
The preparation API's default mode only inspects existing project metadata;
activation explicitly registers the project for an active runtime.

`composeRuntimeServices(product)` builds the graph from the host's choices: where
memory lives (`'home'`, the one store every shipped product opens; `'project'`; or
an explicit path), whether a workspace trust owner stands in front of every ask
(`'surface'` or `'none'`), how an ask is raised (`permissionHost.raiseApproval`,
by default the graph's own broker), and `extras` for what only that host adds.
The terminal app, the Agent and the daemon each compose through it. A product
that runs once per home can also keep approvals, watchers and channel policies
per user (`roots.stateScope: 'home'`), claim the home as its single writer
(`homeSingleWriter: 'claim'`), keep its project knowledge in the agent's own
store with no wiki (`knowledge: 'agent'`), keep agent hooks from spawning agents
(`hookAgentRuns: 'withhold'`), and open the code index and pairing tokens only
when something reads them (`codeIndex` and `pairingTokens: 'on-demand'`).

The platform does not replace your server framework. You still own:
- **request routing**: matching incoming requests to the handlers this package builds.
- **concrete service implementations**: the objects (session stores, provider clients, and so on) the route-handler factories are built from.
- **auth/session storage**: where tokens and sessions actually live; the platform gives you the auth/scope helpers, not the storage.
- **host-specific surface/storage root decisions**: where on disk or in which bucket your host keeps its state.
- **runtime bootstrapping**: starting your process and wiring these pieces together.
- **concrete host policies** like CORS, TLS termination, and deployment-specific auth envelopes.

## Daemon adoption at startup

Full-surface hosts such as the TUI call `startHostServices` to find the daemon
they work with and to start the HTTP listener when one is configured and the
caller can compose it. The daemon itself is never one of them:
`startHostServices` never constructs a `DaemonServer` in the calling process
and never starts one. The daemon is a separate product (`goodvibes-daemon`)
with its own composition root and its own service unit; a host adopts an
already-running compatible daemon. Starting an installed but stopped daemon is
the service manager's job (`platform/runtime/client/daemon-autostart.ts`).

Every program uses the daemon (`daemon.enabled` is retired and kept only for
3.5.0 rollback compatibility, so `resolveDaemonEnabled` always returns `true`;
use `daemon.connectedHost.enabled: false` to stop dialing any daemon and
`service.autostart: false` to stop starting the daemon service at login). The
shared pure decision in `decideDaemonAdoption`
(`platform/runtime/daemon-adoption-policy.ts`) maps a port probe and an identity
probe onto one of these outcomes, reported as `daemonStatus.mode`:

- **`external`** (adopt): a compatible GoodVibes daemon answers on the
  configured host/port. The host runs without owning the daemon process.
- **`incompatible`**: a GoodVibes daemon answers, but it is of another major
  version, or older than this host on major.minor (it may not serve every
  method the host calls). The host reports both versions and the next step
  (restart the daemon with `goodvibes-daemon restart-service`, or update the
  older program) and runs without one.
- **`blocked`**: the configured port is occupied by a process that does not
  verify as a GoodVibes daemon. The host runs without a daemon rather than
  guessing.
- **`unavailable`**: the port is free and no daemon is running; the reason
  names `goodvibes-daemon install-service`.
- **`disabled`**: the caller's own gate (such as `daemon.connectedHost.enabled: false`) is false (`daemon.enabled` itself is retired and kept only for 3.5.0 rollback compatibility).

The identity probe sends the shared token only to a process that has proved,
by answering a challenge, that it already holds the same token and listens on
the port the host dialled (the proof covers the port, so a process elsewhere
that relays the challenge to the real daemon gets nothing usable). With a token
configured, an answer without a valid proof, a 200 included, is not the daemon.
With no token configured, a daemon that answers is adopted but reported
`authenticated: false`.

Hosts read `daemonStatus`; the returned handle holds no daemon object.

`httpListenerStatus` reports on a different, separate service: the optional
HTTP listener gated by `danger.httpListener` (default off). Unlike the daemon,
the listener genuinely can be constructed in-process, so its modes include a
real `"embedded"` state (`embeddedHttpListener` on the handle is non-null in
that case) alongside `"disabled"`, `"blocked"`, and `"unavailable"`.

## Recommended embedding pattern

1. Build concrete service/context adapters in your host app.
2. Create the daemon route handlers from those adapters.
3. Route incoming requests into the appropriate handler or dispatcher.
4. Keep platform semantics inside this repo and adapt them through your host-specific wiring.

The example at [daemon-fetch-handler-quickstart.ts](../examples/daemon-fetch-handler-quickstart.ts) shows the intended shape.

## Error handling

All platform errors extend `GoodVibesError`. The daemon surface emits typed errors across the full `EngineErrorKind` union (`'auth'`, `'config'`, `'contract'`, `'network'`, `'not-found'`, `'protocol'`, `'rate-limit'`, `'service'`, `'internal'`, `'tool'`, `'validation'`, `'unknown'`). Tool-execution, upstream-service, protocol, and daemon-internal failures surface through their matching kind so callers do not need to infer them from English messages. See [Error Kinds](./error-kinds.md) for details.

```ts
import { GoodVibesError } from '@goodvibes/engine/platform/errors';

try {
  await handler(req);
} catch (err) {
  if (err instanceof GoodVibesError) {
    switch (err.kind) {
      case 'auth':
        // scope or token problem, return 401/403
        break;
      case 'validation':
        // bad request shape, return 400
        break;
      case 'service':
      case 'protocol':
      case 'tool':
      case 'internal':
        // Upstream service, wire-protocol, tool, or daemon-internal failure.
        break;
      case 'unknown':
        // unexpected failure, log with full err context
        break;
      default:
        throw err;
    }
  }
}
```

## Observability

`PlatformObserver` is not part of the daemon route-handler surface itself: `bootDaemon`
and `DaemonServer` take no observer option. It belongs to the client platform
(`createGoodVibesPlatform`), the HTTP client other code uses to call a running
daemon's API, so it is the right tool when your host both embeds daemon routes
and also talks to a daemon (its own or another one) as a client. Use
`createConsoleObserver` during development or wire a custom observer for
production telemetry pipelines. See [Observability](./observability.md) for the
full observer API.

```ts
import { createGoodVibesPlatform, createConsoleObserver } from '@goodvibes/engine/platform';

const platformClient = createGoodVibesPlatform({
  baseUrl: 'https://daemon.example.com',
  authToken: process.env.GV_TOKEN,
  observer: createConsoleObserver(),
});
```

## Related

- [Daemon batch processing](./daemon-batch-processing.md): opt-in provider Batch API queuing through the daemon.
- [Provider and model API reference](./provider-model-api.md): model-catalog discovery, live model selection, and `providers`-domain SSE events.
- [Runtime Surfaces](./surfaces.md), [Error Kinds](./error-kinds.md), and [Observability](./observability.md).
