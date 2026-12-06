# Observability

> **Surface scope:** This document covers the observability stack for the **full surface (Bun runtime)**. Most observer APIs (`PlatformObserver`, `createConsoleObserver`) are also available on companion surfaces (React Native, Expo, browser) via their surface-specific entry points. See [Published Surface Matrix](./surfaces.md) for the full breakdown.

This guide covers the platform's observability stack: structured logging, runtime event feeds, session telemetry, health monitoring, failure forensics, and diagnostic panels.

## Logging

> **Daemon embedders only:** The `configureActivityLogger` API and `logger` singleton are intended for daemon-embedder use. Consumer apps should pass a `PlatformObserver` via the `observer` option when constructing the platform (`createGoodVibesPlatform({ ..., observer })`) or subscribe to runtime events via `platformClient.realtime.viaSse()` / `platformClient.realtime.viaWebSocket()`, instead of writing to the activity log directly.

### ActivityLogger

The platform ships a persistent, buffered activity logger that writes structured entries to `.goodvibes/logs/activity.md`. It is the primary debug trail for production diagnosis.

```ts
import { configureActivityLogger } from '@goodvibes/engine/platform/platform/utils';
import { homedir } from 'node:os';
import { join } from 'node:path';

// Call once at startup with the log directory path. The example below uses
// the cross-platform `homedir()` resolver so it works on Linux/macOS/Windows;
// daemon embedders should use the resolved `daemonHomeDir` from their config
// system instead of hardcoding a path.
configureActivityLogger(join(homedir(), '.goodvibes', 'logs'));
```

The logger is a singleton (`logger`) used throughout the platform. It exposes four levels:

```ts
import { logger } from '@goodvibes/engine/platform/platform/utils';

logger.info('session started', { sessionId });
logger.warn('retry triggered', { attempt, delayMs });
logger.error('provider call failed', { status, code });
logger.debug('[AdaptivePlanner] auto-selected', { sessionId, durationMs });
```

Each call produces a structured Markdown entry (the outer four-backtick fence escapes the inner triple-backtick `json` block):

````
[2026-04-15T10:23:01.042Z] [INFO] session started
```json
{
  "sessionId": "sess_abc123"
}
```
````

### Write behavior

Log entries are buffered in memory and flushed in batches. The write itself is synchronous (`appendFileSync`) on purpose. An earlier async implementation could still have a write in flight when the process exited, so a daemon shutting down or handing over lost its last lines at exactly the moment they mattered most. Batching keeps the blocking cost bounded, since a batch is at most `LOG_BUFFER_MAX` entries:

- Entries flush automatically after **100 ms** (hardcoded; `LOG_FLUSH_INTERVAL_MS` is an internal constant, not a public configurable).
- Buffer flushes immediately when it reaches **10 entries** (hardcoded; `LOG_BUFFER_MAX` is an internal constant, not a public configurable).
- If `configure()` has not been called, entries are buffered in memory (up to a 1,000-entry cap; older entries are dropped past that, with a warning entry recording how many were lost) until a log directory is set.

The live file rotates once it reaches 10 MB. It is renamed to `activity.md.1` (a single backup, overwritten on the next rotation) and a fresh `activity.md` is started, so a long-lived daemon's debug log does not grow without bound.

If the log directory disappears while the process is running, the logger recreates it and retries the write. If the destination still cannot be written after 3 consecutive flush failures, the logger reports that once to `stderr` and then stops accepting entries for that destination rather than retrying (and failing) on every flush forever.

Log data keeps its values, masked by what they hold (`redactDiagnosticValue` in `platform/src/platform/utils/redaction.ts`). No model is asked and the same entry is written the same way every time:

- Numbers, booleans and `null` are written as they are.
- Text (an `error`, a `reason`, a `url`, a `message`) is written with credential material masked: issuer token formats (`ghp_`, `xoxb-`, `AKIA`, ...), `sk-`/`key-` tokens, the token after `Bearer`, values of credential-named assignments (`password=...`), loaded owner-profile values and card numbers. Paths and the user name are kept, because the log stays on this machine.
- A field whose name declares credential material (`password`, `apiKey`, `authorization`, `cookie`, a name ending in `token` or `secret` such as `botToken`, card fields) is written as `[REDACTED]`; an owner-profile field (addresses, phone numbers, quiet hours) as `[REDACTED_PROFILE]`. The names are declared in `platform/src/platform/utils/field-kind-reading.ts`.
- An `Error` value is written as its name and masked message.

Never put a secret under an ordinary field name: only its credential-shaped parts would be masked.

---

## Runtime events

### Event architecture

All runtime state changes are communicated through typed events wrapped in an `EventEnvelope`. The envelope carries trace context, enabling end-to-end correlation across turns, tasks, and agents:

```ts
interface EventEnvelope<TType, TPayload> {
  type: TType;          // event type string
  ts: number;           // epoch ms
  traceId?: string;     // correlation trace ID; provide a shared ID to correlate fan-out
  sessionId?: string;
  turnId?: string;
  agentId?: string;
  taskId?: string;
  source?: string;      // emitting subsystem
  payload: TPayload;
}
```

Create an envelope. `createEventEnvelope` requires `sessionId` and `source` in the context; `traceId` is taken from the context when supplied (it is not generated automatically). Pass a shared `traceId` to correlate fan-out envelopes under one trace:

```ts
import { createEventEnvelope } from '@goodvibes/engine/platform/transport-core';

const envelope = createEventEnvelope(
  'TURN_SUBMITTED',
  { turnId: 'turn_xyz', prompt: 'Hello' },
  { sessionId: 'sess_abc', source: 'orchestrator' },
);
```

### Event domains

Events are partitioned into named domains. Subscribe only to the domains relevant to your use case to reduce transport overhead.

Available runtime domains:

| Domain | Events |
|---|---|
| `agents` | Agent lifecycle: spawn, complete, fail |
| `automation` | Automation job state |
| `communication` | Channel and message communication events |
| `compaction` | Context compaction start/complete |
| `control-plane` | Session and control events |
| `contracts` | Contract lifecycle: created, shaped, planned and plan checks, group and unit status, every check with its per-criterion readings, nudges, regressions, stalls, planned fixes, owner escalations and replies, gates, commit, passed, failed, cancelled |
| `config` | Key-level settings-change notices, carrying the dotted key, its ownership scope, and the new value (a secret-bearing key travels by name only, with no value field) |
| `deliveries` | Outbound delivery tracking |
| `fleet` | Live process-registry node lifecycle: started, state changed, finished, blocked on user, unblocked |
| `forensics` | Failure report generated |
| `gate` | Every tool call through the gate: requested, boundary checked, stakes read, preset evaluated, decision emitted, preset changed |
| `knowledge` | Knowledge base updates |
| `mcp` | MCP tool call lifecycle |
| `ops` | Operator ops plane |
| `planner` | AdaptivePlanner decisions |
| `plugins` | Plugin state changes |
| `providers` | Provider health transitions |
| `routes` | Route registration changes |
| `security` | Security policy events |
| `session` | Session lifecycle |
| `surfaces` | UI surface events |
| `tasks` | Task lifecycle |
| `tools` | Tool call dispatch and results |
| `transport` | Connection state (connect, reconnect, disconnect) |
| `turn` | Turn lifecycle (submitted, streaming, completed, cancelled, `STREAM_DELTA` deltas) |
| `ui` | UI interaction events |
| `watchers` | File/resource watcher state |
| `workspace` | Workspace lifecycle events |

For the complete list of event types and their payload shapes, see [Runtime events reference](./reference-runtime-events.md).

A contract's decisions (why a unit was nudged, a fix planned, an escalation raised, the contract passed) are recorded in the contract tree with the decision-log ids of the Jev readings behind them. They are an audit trail, not high-volume runtime events.

### Subscribing via SSE

```ts
const stop = platformClient.realtime.viaSse().turn.on('TURN_COMPLETED', (event) => {
  console.log('turn completed', event.turnId, event.stopReason);
});

// Unsubscribe
stop();
```

Filter to specific domains to reduce server-side event fan-out:

```
GET /api/control-plane/events?domains=turn,tools,forensics
```

What a stream may carry is decided once, when it opens, from the credential.
An admin (the operator token, or a paired device or admin user without a
narrowing `scopes` list or holding `'*'`) receives every domain. A non-admin
user (or a credential narrowed by `scopes`) receives only the domains and
events that carry no setting values, approvals, tool arguments or output,
conversation text (a task's prompt included), other people's sign-ins, or the
owner's records (the work plan, a delivery's recipient): `providers`,
`plugins`, `mcp`, `transport`, `compaction`, `ui`, `ops`, `automation`,
`routes`, `watchers`, `surfaces` and `workspace`. Surface messages reach it
only with `read:transcripts`. The `ready` frame lists
the domains the stream got and any it withheld; a stream that asks only for
withheld domains is refused with `403 EVENT_ACCESS_DENIED`. `GET /api/events`
is the same stream under an older path, with the same ids, replay and
per-credential domains.

### Subscribing via WebSocket

```ts
const stop = platformClient.realtime.viaWebSocket().agents.on('AGENT_COMPLETED', (event) => {
  console.log('agent done', event.agentId);
});
```

### Envelope-level subscription

Use `onEnvelope` instead of `on` to access the full trace context:

```ts
feed.turn.onEnvelope('TURN_COMPLETED', (envelope) => {
  console.log(envelope.traceId, envelope.ts, envelope.payload);
});
```

### Payload summaries

Two high-cardinality payload fields are emitted as **structured summaries** rather than raw content to keep the event stream safe for external subscribers, on-disk traces, and OTel export.

**`ToolResultSummary` on `TOOL_SUCCEEDED` / `TOOL_FAILED`**. The `result` field on these events is a `ToolResultSummary` describing the raw tool output without embedding it:

```ts
export interface ToolResultSummary {
  /** Discriminant for the result shape: 'text' | 'json' | 'error' | 'binary' | ... */
  kind: string;
  /** Approximate byte size of the raw result. */
  byteSize: number;
  /** Optional short preview (first N chars, never credentials). */
  preview?: string;
}
```

Do not rely on `payload.result` being the raw tool return value. Downstream consumers that need the full result should read it from the tool-call ledger, not the event stream.

**`promptSummary` on `LLM_REQUEST_STARTED` and `contentSummary` on `LLM_RESPONSE_RECEIVED`**. Neither carries the prompt or the response:

```ts
promptSummary: { length: number; first100chars: string } | string;
contentSummary: { length: number; first100chars: string } | string;
```

Both are redacted placeholders, a string such as `<redacted-length-unknown>` or `<response awaiting publication review>`, or empty, whatever `telemetry.includeRawPrompts` says. That setting only opens the raw telemetry view (`view: 'raw'`) to an authorized reader, and the daemon logs a warning at start and each time it is turned on.

### Dispatch ordering

`RuntimeEventBus.emit` dispatches listener callbacks **asynchronously via `queueMicrotask`**. Emitters return synchronously before any listener runs, so listeners cannot reorder or re-enter the emitter on the current stack frame.

Guarantees:
- Emit order matches dispatch order: microtasks are FIFO within the current task.
- An error thrown by one listener does not prevent subsequent listeners from running.
- Listeners registered during an in-flight dispatch do not receive that dispatch; they are picked up on the next emit.
- Tests that assert on side effects from a listener must `await` a microtask flush (e.g. `await Promise.resolve()`) before asserting.

One case bypasses this queueing on purpose. When a listener throws, the bus dispatches a self-reporting `OPS_LISTENER_MISBEHAVING` event directly to that event type's listeners and to the `ops` domain's listeners, with no `queueMicrotask` in between. This avoids a recursion path where a listener watching for misbehaving listeners could itself misbehave and loop. It fires the first time a given listener throws, not on every subsequent error from the same listener. This path is internal; application code should never call it directly.

### RuntimeEventFeed API

```ts
interface RuntimeEventFeed<TEvent> {
  // Subscribe to payload only
  on(type, listener): () => void;
  // Subscribe to full envelope (includes traceId, sessionId, etc.)
  onEnvelope(type, listener): () => void;
}

interface RuntimeEventFeeds<TDomain, TEvent> {
  domains: readonly TDomain[];
  domain(domain: TDomain): RuntimeEventFeed<TEvent>;
  // Direct domain access: feeds.turn, feeds.agents, etc.
}
```

---

## Telemetry

### Session telemetry

The telemetry snapshot (`telemetry.snapshot` and the metrics endpoint) computes `sessionMetrics` when it is asked for, from the owners that already count each figure: turns and token usage (`inputTokens`, `outputTokens`, `cacheReadTokens`) from the foreground conversation, tool calls, tool failures and agents spawned from the telemetry service's own event counts, permission answers and denials from the gate's decisions, and errors and warnings from the recorded events. Nothing is kept for it between snapshots, so a request costs nothing until a snapshot is read. The OTLP metric `goodvibes.session.tokens` carries the same token counts.

`runtime.traceExport` says whether this process records spans (`telemetry.otelMode`), which collectors it sends them to (`endpoints`, empty when spans stay in-process), and which of those are down now (`unreachable`). A collector is down once a batch failed after all its retries; while it is down each later batch is tried once, the change is logged once each way, and shutting down does not wait out a retry.

### Tool call telemetry

Tool calls are tracked individually through the `tools` event domain. Subscribe to `tools` events to build per-tool latency histograms or error-rate dashboards.

### Token usage

Token counts arrive on the `turn` domain's `LLM_RESPONSE_RECEIVED` events; the conversation domain keeps per-turn and per-session usage (`currentTurnUsage`, `sessionUsage`).

---

## Health monitoring

### System health

The health read model (`createObservabilityReadModels(runtimeServices).health`, and `integrationHelpers.getHealthSnapshot()` for the operator API) lists the degraded domains and their problems: `providerProblems` (providers the registry currently records as unusable or limited), `degradedMcpServers`, `quarantinedMcpServers`, `integrationProblems`, the daemon listener's and the ACP connections' transport state, and session recovery.

### SLO collector

`SloCollector` measures three end-to-end SLO metrics from the runtime event stream (one listener on the `turn` domain, one on `gate`):

| SLO Metric | Key | Measured from |
|---|---|---|
| Turn start latency | `slo.turn_start.p95` | `TURN_SUBMITTED` to the turn's first `STREAM_DELTA` |
| Cancel latency | `slo.cancel.p95` | the cancel request (`TURN_CANCEL.requestedAt`) to `TURN_CANCEL` |
| Permission decision | `slo.permission_decision.p95` | `GATE_REQUESTED` to `DECISION_EMITTED` for the same call |

Metrics are computed as p95 over a rolling 200-sample window.

Every process that answers `health.diagnose` ("Describe a problem" on the System place's Health tab, both terminal apps) or `ops.doctor` (the daemon) builds one collector with its check context. The stuck-turn runbook reports time to first output and time to stop after cancel; the permission-deadlock runbook reports time to a permission decision. Each reads `ok` within the budget in `DEFAULT_BUDGETS`, a warning above it, and "no measurement yet" before the first sample.

```ts
const collector = new SloCollector(eventBus);

const metrics = collector.getMetrics();
// metrics[0].name === 'slo.turn_start.p95'
// metrics[0].value === 1450  // ms
// metrics[0].unit === 'ms'

const counts = collector.getSampleCounts();
// counts['slo.turn_start.p95'] === 47

collector.dispose();
```

---

## Failure forensics

The forensics subsystem automatically generates structured failure reports whenever a turn or task reaches a terminal failure state. Reports capture the full causal chain without requiring manual log correlation.

### Failure classification

The `ForensicsClassifier` maps event context to a `FailureClass` using priority-ordered heuristics:

| Class | Triggered By |
|---|---|
| `cancelled` | Explicit operator cancellation |
| `max_tokens` | Stop reason: `max_tokens` or `context_overflow` (provider `length` is normalized to `max_tokens` upstream) |
| `compaction_error` | Compaction failure recorded |
| `permission_denied` | Permission denial or `hook_denied` stop reason |
| `tool_failure` | Tool execution failure or `tool_loop_circuit_breaker` |
| `cascade_failure` | An MCP server the turn called a tool of was reported failed (`CASCADE_APPLIED` from the `mcp` domain) while the turn was in flight |
| `llm_error` | The stop reason is `provider_exhausted`, `provider_error`, `error`, `stop_sequence` or `content_filter`, or the error message is read as a rate limit, billing, authentication, authorization, service, network or protocol failure |
| `turn_timeout` | The error message is read as a timeout |
| `unknown` | No pattern matched, or the error message could not be read |

The rungs are taken in this order, and the stop reason is checked before the error message is read. The error message is not matched against words. The failure reading (a Jev decision) assigns it a category, and only that category maps to a class. Without a decision model, when the reading is unsure, or when it cannot be had at all (the decision model is unreachable), the category is `unknown`; the report is still published with everything else it collected. A permission denial is the gate's `TOOL_PERMISSIONED` event with `approved: false`. Error text is stored with credential-shaped spans masked.

### FailureReport structure

```ts
interface FailureReport {
  id: string;                        // short hex ID
  traceId: string;                   // full trace ID
  sessionId: string;
  generatedAt: number;               // epoch ms
  classification: FailureClass;
  summary: string;                   // human-readable headline
  stopReason?: string;               // LLM stop reason if applicable
  errorMessage?: string;             // terminal error
  taskId?: string;
  turnId?: string;
  agentId?: string;
  phaseTimings: PhaseTimingEntry[];  // turn: PREFLIGHT, MODEL_REQUEST, STREAM, AFTER_STREAM, TOOLS, AFTER_TOOLS; task: CREATED, RUNNING
  slowPhases: string[];              // phases over the phase table's limit for their kind
  slowPhaseAssessment?: 'table' | 'not-needed'; // 'not-needed' for a cancellation or when no phase was timed
  operationProvenance?: 'classic';   // present on reports produced without a decision model
  phaseLedger: PhaseLedgerEntry[];   // explicit phase transition log
  causalChain: CausalChainEntry[];   // root cause first
  cascadeEvents: CausalChainEntry[];
  permissionEvidence: PermissionEvidenceEntry[];
  budgetBreaches: BudgetBreachEvidence[];
  jumpLinks: ForensicsJumpLink[];    // navigable panel/command references
}
```

Each phase is named for what happens in it: `PREFLIGHT` (local checks before the model call), `MODEL_REQUEST` (until the reply starts), `STREAM` (the reply), `AFTER_STREAM`, `TOOLS` (from the first tool call received until none is in flight) and `AFTER_TOOLS`. Whether a phase was slow is decided in code from one table (`SLOW_PHASE_LIMITS_MS` in `runtime/forensics/slow-phases.ts`: seconds for local phases, minutes for the model and tools); building a report makes no model request beyond the error-message reading. An incident bundle carries `slowPhases` in its evidence. When several failures share one trace, the report ids stay distinct (`3fa91c2e`, `3fa91c2e-2`, ...) so each id resolves to its own report.

### ForensicsRegistry

`ForensicsRegistry` stores and indexes failure reports. It holds at most 100 reports by default (configurable). Oldest reports are evicted when the limit is reached.

```ts
import { ForensicsRegistry } from '@goodvibes/engine/platform/platform/runtime/observability';

const registry = new ForensicsRegistry(200); // custom limit

registry.push(report);

const latest = registry.latest();
const all = registry.getAll();       // newest first
const byId = registry.getById(id);
const count = registry.count();

const unsub = registry.subscribe(() => {
  // fired on every push
});
```

### Exporting reports

Export a single report as JSON:

```ts
const json = registry.exportAsJson(id); // string | undefined
```

Export a full bundle with evidence summary and replay evidence:

```ts
const bundle: ForensicsBundle = registry.buildBundle(id, {
  replaySnapshot: currentReplayState,
});
// bundle.schemaVersion === 'v1'
// bundle.report: the FailureReport
// bundle.evidence: ForensicsEvidenceSummary (counts, slow phases, related IDs)
// bundle.replay: ForensicsReplayEvidence (mismatches, turn summaries)

const bundleJson = registry.exportBundleAsJson(id);
```

### Causal chain analysis

Each `CausalChainEntry` in `report.causalChain` traces one step from root cause to terminal state:

```ts
for (const link of report.causalChain) {
  console.log(
    link.seq,
    link.ts,
    link.description,
    link.sourceEventType,
    link.isRootCause,   // true for the first diagnosed root cause
    link.context,       // tool name, error code, domain, etc.
  );
}
```

### Jump links

Reports include navigable `jumpLinks` that host surfaces render as actionable targets:

```ts
for (const link of report.jumpLinks) {
  // link.kind: 'panel' | 'command'
  // link.target: panel ID or slash command (without leading slash)
  // link.label: 'Replay turn', 'Open health dashboard', etc.
  // link.args: optional pre-selection arguments
}
```

---

## Diagnostics

### Reading and acting on failures

What failed and what can be done about it are served by the live owners, through operator methods every surface and agent can call:

| Need | Operator method |
|---|---|
| Health of every domain | `health.snapshot` |
| Recent errors, events and metrics | `telemetry.errors.list`, `telemetry.events.list`, `telemetry.metrics.get` |
| Retry or cancel a task | `tasks.retry`, `tasks.cancel` (the ops control plane) |
| Agents and their work | `fleet.snapshot`, `fleet.list` |

Each health domain's status comes from its own entities, as their owners announce them: each MCP server, each transport (degraded while it reconnects), each session's last turn, last compaction and recovery, each agent, and each tool's last call. A domain is `failed` when every entity it tracks is failing, `degraded` when some are, and its failure reason names them; one entity failing does not make unrelated work look failed. A cascade rule (`runtime/health/cascade-rules.ts`) reports what a failing domain affects as a `CASCADE_APPLIED` event with `enforced: false` and the remediation playbooks for that failure mode; it does not cancel, block or change another domain's status. Two rules also publish a typed event: `SESSION_UNRECOVERABLE` (session domain) when every tracked session failed to recover, and `TOOL_DISPATCH_ERROR` (tools domain) when every tracked tool is failing; each carries the failure reason and its playbooks, and the terminal app shows it as a notification with the playbook to name in "Describe a problem" (System, Health).

### Panels built by live owners

| Panel | Class | Built by |
|---|---|---|
| Policy | `PolicyPanel` | the policy runtime (`runtime/permissions/policy-runtime.ts`) |
| Divergence | `DivergencePanel` | the policy runtime |
| Security | `SecurityPanel` | its snapshot type is the security read model's shape |

A panel follows one pattern: construct it with its data sources, read `getSnapshot()`, subscribe for changes, and call `dispose()` to release.

Runtime state is read from the runtime store itself: `getState()` returns every domain with its `revision` and `lastUpdatedAt`, the UI read models (`createUiReadModels`) present it to the terminal apps and the web UI, and the runtime event stream carries each transition as it happens.

To debug it, `runtime.state.get` (operator method, admin, `read:health`; `GET /api/runtime/state?domains=session,agents`) returns the daemon's store by domain, and "See the runtime store" (`health.state`, the System place's Health tab) shows the terminal app's or the Agent's own store. Both go through `snapshotRuntimeState` (`runtime/state-snapshot.ts`): dates are ISO text, errors `{ name, message }`, bigints decimal text, binary data `"<N bytes>"`; credential fields read `[REDACTED]`, owner-profile fields `[REDACTED_PROFILE]` and credential-shaped text is masked; nesting stops at 8 levels and a snapshot at 20,000 values, each cut reading `"[Truncated]"` with `truncated: true`. Nothing is computed until a snapshot is asked for.

### Provider health

The provider registry owns provider health. Every provider call goes through `instrumentedLlmCall`, which records the outcome: a failure on credentials marks the provider `auth_error` for 10 minutes, a spent account marks it `unavailable` for 10 minutes, a rate limit marks it `rate_limited` until its retry-after (60 seconds when none is given), and a network, timeout or server failure marks it `unavailable` for 60 seconds. A provider whose model listing failed in the startup sweep in a way that says its calls fail too (nothing answered, a timeout, credentials or billing refused, a 5xx) is marked `unavailable` for 10 minutes; a listing the endpoint refused as a request (a 400 or 404 from a listing route the sign-in does not offer, as the OpenAI subscription's always does) or an empty list marks nothing, because calls to the provider still work. A successful call or registering the provider again clears any of these sooner; when a hold ends the provider is routed again, so a key renewed, a bill paid or a local server started later is picked up without a restart.

```ts
const health = providerRegistry.health();
// Map<providerId, { status, since, until?, reason }>; a provider absent is healthy or not yet called.
```

The route planner leaves out models on `unavailable` and `auth_error` providers, the provider optimizer does the same in `auto` mode, and the health views list every provider in the map.

---

## PlatformObserver: pluggable telemetry hooks

The `PlatformObserver` interface lets you attach custom telemetry through the public platform surface. All methods are optional; the platform works identically whether an observer is provided or not.

### Interface

```ts
import type { PlatformObserver } from '@goodvibes/engine/platform';

export interface PlatformObserver {
  /** Called for every event dispatched through the RuntimeEventBus. */
  onEvent?(event: AnyRuntimeEvent): void;

  /** Called when the platform catches and is about to rethrow a GoodVibesError. */
  onError?(err: GoodVibesError): void;

  /** Called when another callback throws at a transport seam. Notification only. */
  onObserverError?(err: Error): void;

  /**
   * Called at HTTP/SSE/WS transport boundaries. An HTTP `recv` carries the
   * response `status` (error statuses too) and `durationMs`.
   */
  onTransportActivity?(activity: {
    readonly direction: 'send' | 'recv';
    readonly url: string;
    readonly status?: number;
    readonly durationMs?: number;
    readonly kind?: 'http' | 'sse' | 'ws';
  }): void;

  /**
   * Called when auth state transitions. `replace` is a token the caller set
   * over an existing one (`auth.setToken`); `refresh` is only the platform's
   * own automatic refresh. `to: 'credential'` is a login whose token was
   * returned to the caller but not stored (`persistToken: false`, or no
   * token store); the stored state did not change.
   */
  onAuthTransition?(transition: {
    readonly from: 'anonymous' | 'token' | 'credential';
    readonly to: 'anonymous' | 'token' | 'credential';
    readonly reason: 'login' | 'logout' | 'replace' | 'refresh' | 'expire';
  }): void;
}
```

### Registering an observer

Pass an observer in `GoodVibesPlatformOptions` when constructing the platform:

```ts
import { createMemoryTokenStore } from '@goodvibes/engine/platform/auth';
import { createGoodVibesPlatform, createConsoleObserver } from '@goodvibes/engine/platform';

const platformClient = createGoodVibesPlatform({
  baseUrl: 'http://127.0.0.1:3421',
  tokenStore: createMemoryTokenStore(),
  observer: createConsoleObserver({ level: 'debug' }),
});
```

The observer is propagated internally to the operator transport, peer transport, auth client, and realtime connectors, all from the single `observer` field on `GoodVibesPlatformOptions`. You do not need to wire it separately to each subsystem.

### Observer error isolation

Every observer call site goes through a shared `invokeObserver` helper instead of an ad hoc try/catch:

```ts
invokeObserver(() => observer?.onAuthTransition?.(transition), { label: 'onAuthTransition' });
```

`invokeObserver` calls the callback, catches anything it throws, and returns `{ ok: true }` or `{ ok: false, error }`. A thrown error is not silently dropped. By default it is reported once to `console.warn` (prefixed `[platform:observer] observer callback failed`, with the optional `label` identifying the call site) before isolation swallows it, so a broken observer is visible without being allowed to break platform flow. A caller that wants to handle a failure itself can pass `{ report: false }` to suppress the default warning. An observer that throws will never disrupt the platform; this is the hard correctness invariant for the observer contract.

### Console adapter

`createConsoleObserver` is the built-in development adapter. It logs auth transitions and errors at `info` level, and transport activity + runtime events at `debug` level.

```ts
import { createConsoleObserver } from '@goodvibes/engine/platform';

const observer = createConsoleObserver({ level: 'debug' });
```

Output example:
```
[platform:observer] auth transition anonymous → token (login)
[platform:observer] transport recv http https://daemon.example.com/login status=200 142ms
```

### OpenTelemetry adapter

`createOpenTelemetryObserver` accepts a pre-configured OTel `Tracer` and `Meter`. There is no hard dependency on `@opentelemetry/*`. The adapter accepts structurally matching interfaces so consumers bring their own.

```ts
import { trace, metrics } from '@opentelemetry/api';
import { createOpenTelemetryObserver } from '@goodvibes/engine/platform';

const observer = createOpenTelemetryObserver(
  trace.getTracer('goodvibes-platform'),
  metrics.getMeter('goodvibes-platform'),
);
```

Metrics emitted:

| Metric | Type | Description |
|---|---|---|
| `platform.auth.transitions` | Counter | Auth state transitions, tagged with `from`, `to`, `reason` |
| `platform.errors` | Counter | platform errors, tagged with `kind` and `category` |
| `platform.transport.duration_ms` | Histogram | HTTP transport call duration (recv only), tagged with `kind` and `status` |

Spans emitted:

| Span | When |
|---|---|
| `platform.auth.transition` | On each auth state transition |
| `platform.error` | On each `GoodVibesError` |

Transport seams (HTTP, SSE and WebSocket `onTransportActivity`, `onEvent` and `onError`) use a transport-level helper instead. A throwing callback there goes to the observer's optional `onObserverError(err)` when it defines one; otherwise it is reported once to `console.warn` and never disrupts the transport.

### Wire-up status

The following table shows which `PlatformObserver` callbacks each transport seam calls. "Wired" means the seam actively invokes the callback; "Not wired" means that seam is not observed.

| Seam | Status |
|---|---|
| `createGoodVibesAuthClient`: `onAuthTransition` on login | Wired |
| `createGoodVibesAuthClient`: `onAuthTransition` on logout (clearToken) | Wired |
| `createGoodVibesAuthClient`: `onAuthTransition` on setToken (`login` from anonymous, `replace` over a token, `logout` for null) | Wired |
| `AutoRefreshCoordinator`: `onAuthTransition` reason `refresh` or `expire` | Wired |
| `OperatorApiClient` or `PeerApiClient` HTTP transport: `onTransportActivity` (send + recv with status, error statuses included) | Wired |
| SSE transport: `onTransportActivity` (send on connect, recv on event) | Wired |
| WebSocket transport: `onTransportActivity` (send on connect, recv on message) | Wired |
| SSE or WebSocket transport: `onEvent` (incoming remote runtime events) | Wired |
| HTTP transport error sites: `onError` | Wired |
| SSE or WebSocket transport error sites: `onError` | Wired |
| `RuntimeEventBus.emit` (platform-internal bus): `onEvent` | Not wired, internal bus is not observable via PlatformObserver |

### W3C traceparent propagation

The transport layer can inject W3C Trace Context headers (`traceparent`, `tracestate`) into outgoing HTTP and realtime requests from GoodVibes's active native trace context (zero external dependencies), falling back to an active OpenTelemetry span when no native span is active.

Two helpers are exported from `@goodvibes/engine/platform/transport-core`:

```ts
import {
  injectTraceparent,
  injectTraceparentAsync,
} from '@goodvibes/engine/platform/transport-core';

// Async: injects GoodVibes's active native trace context first; if none is active,
// falls back to `@opentelemetry/api` via dynamic import on first call (then caches).
// Use this for HTTP, SSE and WebSocket requests.
const headers: Record<string, string> = {};
await injectTraceparentAsync(headers);
// headers['traceparent'] = '00-<traceId>-<spanId>-01'  (if native or OTel span active)

// Synchronous: injects GoodVibes's active native trace context first; if none is active,
// falls back to `@opentelemetry/api` only where a global `require` exists (CommonJS hosts).
injectTraceparent(headers);
```

Both functions first inject GoodVibes's active native W3C trace context (`traceparent`/`tracestate`) with zero external dependencies, falling back to `@opentelemetry/api` only when no native span is active. They become no-ops only when neither a native span nor an active `@opentelemetry/api` span exists. There is no hard dependency on `@opentelemetry/*`: OTel fallback detection happens at runtime via dynamic import (async) or a global `require` (sync, CommonJS hosts only), and bundlers see no statically-analysable `import('@opentelemetry/api')`.

---

## Contract events

A contract emits one event per step on the `contracts` domain. The events a surface usually follows:

```ts
feed.contracts.on('CONTRACT_CHECKED', (event) => {
  // One check of a unit, group or the deliverable, with each criterion's reading.
  const { scope, targetId, result, criteria } = event;
  // criteria: { criterionId, verdict: 'met' | 'unmet' | 'unshown', probabilityUnmet, outcome }[]
});

feed.contracts.on('CONTRACT_NUDGED', (event) => {
  // A unit's agent was told what is wrong; it fixes it and is checked again.
  const { unitId, kinds, criterionIds } = event;
});

feed.contracts.on('CONTRACT_ESCALATED', (event) => {
  // The owner is asked to decide; the question is plain text ready to show.
  const { escalationId, reason, question } = event;
});
```

A unit passes only when every judged criterion reads met. `CONTRACT_PASSED`, `CONTRACT_FAILED` and `CONTRACT_CANCELLED` end a contract. Every event type and field is listed in the [Runtime events reference](./reference-runtime-events.md#contracts).

---

## Judgment analytics

Every Jev reading the engine takes is recorded in the state layer's decision log (`<workspace>/.goodvibes/<surface>/decisions.sqlite`): the call, what the decision concluded (a `readings` note), what code did with it (an `action` note) and, once known, what was right (a `truth` note from a calibration fixture, an owner correction or an observed outcome). The observe subsystem (`@goodvibes/engine/platform/platform/observe`) reads it without making new calls:

A decision log written by a build this one does not recognise (a newer schema version) or a file that is not a database is never deleted and never stops start-up: it is moved to `decisions.sqlite.unrecognized-<n>` beside the log, a new log starts, and the composition's `decisionLogNotice` and the activity log say where the old one went.

The log keeps 30 days of entries, and at most the newest 100,000; an entry carrying a `truth` note is kept whatever its age, because accuracy reports and calibration read it. Older entries and their notes are removed in small batches about ten seconds after start-up and once a day, so start-up never waits on a large log. A note written after the work it describes (readings, the action taken) never turns that work into a failure: when the log cannot write it, the count goes up and the activity log carries one warning.

| Analysis | What it reads |
|---|---|
| Accuracy against confidence | Per decision, the share of ground-truth checks it got right, per confidence bin, against its registered accuracy floor |
| Threshold sweeps | Every logged reading re-banded at each threshold: the share code would act on alone, and the accuracy among ground-truth checks that clear it |
| Drift | Per decision and time window, the signal distribution, the act/confirm/escalate mix and the answering models, with a change flag computed in code from the thresholds in `observe/thresholds.ts` |
| Question discovery | Readings stuck in confirm or escalate, grouped by decision, site and question, with example decision ids and what code did with them |
| Calls outside a registered battery | Logged calls naming no registered decision |
| Judgment cost | Jev calls, tokens and latency by decision and site, priced through the cost attribution pricing (unpriced, never $0, for an unknown model) |

`bun run observe:report` prints every analysis for a log (`--log`, or the one surface log under `--workspace`, narrowed with `--surface`), plus the `judgment-accuracy` eval suite: one eval scenario per decision with ground truth, whose quality dimension scores accuracy against the decision's floor, so the eval scorecard, baseline and gate cover judgment accuracy. `--check` exits 1 when a decision is below its floor or a call was made outside a registered battery. `bun run observe:proof` seeds a fresh log from a live calibration run and shows every analysis producing output; it needs a live `TYPESAFE_API_KEY` endpoint, and takes `--all` (calibrate every registered decision) or `--only a,b`.

| Option | Effect |
|---|---|
| `--since <iso>`, `--until <iso>` | Limit the readings to a time range |
| `--battery <name>`, `--site <site>` | Limit the readings to one decision or one call site |
| `--no-calibration` | Leave out the calibration (fixture) readings |
| `--thresholds 0.6,0.7,0.8` | The thresholds the sweep re-bands at |
| `--window 30m\|6h\|1d` or `--windows <n>` | The drift window size, or how many windows to compare |
| `--limit <n>` | The most readings to load |
| `--budgets <json-file>` | Explicit per-decision volume limits |
| `--check-volume` | Exit 1 when a decision's call volume breaches its budget; requires `--budgets` and refuses a truncated window (raise `--limit` or narrow the window) |
| `--json` | Print the analysis as JSON |

A usage error exits 2.

`bun run judgment:lint` runs in `validate`: it fails when a registered decision has no fixture expecting one of its answers (each yes or no, option, rubric level or route), or when engine source asks Jev outside a registered decision.

The observe subsystem also holds the eval registry (newest suite and gate result per suite, with subscribe) and the cost tracker (session usage, per-refresh cost history and per-agent cost rows, driven by the turn and agent feeds) that the TUI's Evaluations tab (Work place) and Cost panel show.

## Next reads

- [Performance and Tuning](./performance.md)
- [Realtime and telemetry](./realtime-and-telemetry.md)
- [Runtime events reference](./reference-runtime-events.md)
- [Error handling](./error-handling.md)
- [Troubleshooting](./troubleshooting.md)
