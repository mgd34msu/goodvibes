# Feature settings

Every platform capability is a first-class setting in its natural configuration
domain. There is no separate enablement namespace: turning a feature on, off, or
into one of its modes is done through the same settings keys that tune it
(`behavior.compactionStrategy`, `sandbox.enabled`, `notifications.adaptiveSuppression`,
`web.enabled`, ...). Surfaces render the per-feature metadata exported as
`FEATURE_SETTINGS` from `@goodvibes/engine/platform/platform/runtime/feature-flags`:
each feature's domain, enablement shape (boolean or enum with its active
values), associated tuning keys, real behavior description, restart
requirement, and stock default.

Defaults are owner-ruled: a default-off feature is a chosen default on a fully
configurable capability, never unreachable machinery.

## How enablement works

- The platform derives each internal capability gate from its bound settings key at
  startup and keeps it live through config subscriptions. Setting
  `behavior.compactionStrategy` to `off` turns session compaction off;
  setting `sandbox.judgment` to `auto-approve` opts into judgment auto-approval.
- Several features share one key as its real option shape: the compaction pair
  rides `behavior.compactionStrategy` (`off`/`structured`/`distiller`), the
  OpenTelemetry pair rides `telemetry.otelMode`
  (`off`/`in-process`/`remote-export`).
- Restart-gated features (the permissions engine and simulation, unified task
  tracking, the OTel foundation and remote export, policy signing, the policy
  bundle registry, the overflow spill backend, adaptive notification
  suppression, integration delivery SLO, daemon auto-update, exec sandbox) accept
  live settings changes but honestly report pending-restart instead of faking a
  live apply. The daemon's `flags.status` read lists each such feature with the
  state it is running in and the saved state that applies at the next start;
  `config.get` returns saved values only. Web UI Settings shows both states on
  the feature and offers the daemon restart.
- There is no separate kill switch: to switch a capability off, change its
  settings key.

## Capability catalog

| Feature | Setting (enablement) | Active when | Default | Restart | Notes |
|---|---|---|---|---|---|
| Permissions policy engine | `permissions.engine` | `policy-engine` | `baseline` (off) | yes | Layered tool/path/parameter rules; dark until divergence evidence clears the gate. |
| Permissions simulation | `permissions.simulation` | `true` | on | yes | Shadow dual-evaluator divergence recording; never blocks execution. |
| Divergence dashboard + enforce gate | `permissions.divergenceDashboard` | `true` | on | no | Tunes via `permissions.divergenceThreshold`, `permissions.maxDivergenceRecords`. |
| Shell command parsing | `permissions.commandParser` | `ast` | `ast` (on) | no | Per-segment verdicts with automatic fallback to `flat`; catastrophic block identical in both modes. |
| Policy signing | `policy.requireSignedBundles` | `true` | off | yes | HMAC validation of policy bundles; with it on, a bundle without a valid signature, or any bundle when `GOODVIBES_POLICY_SIGNING_KEY` is unset, is refused. |
| Policy bundle registry | `policy.registryEnabled` | `true` | off | yes | Promote/rollback registry + the Policy tab of Permissions and safety; tunes via `policy.bundleSource`, `policy.bundlePath`. Read at startup. |
| Notification verbosity modes | `behavior.hitlMode` | `quiet`/`balanced`/`operator` | `balanced` (on) | no | `off` keeps the baseline delivery policy and rejects mode changes. |
| Tool-result reconciliation | `behavior.toolResultReconciliation` | `reconcile` | `reconcile` (on) | no | `warn-only` logs dangling tool calls without synthetic results. |
| Session compaction | `behavior.compactionStrategy` | `structured`/`distiller` | `structured` (on) | no | `off` runs sessions uncompacted; threshold via `behavior.autoCompactThreshold`. |
| Distiller compaction strategy | `behavior.compactionStrategy` | `distiller` | off (structured) | no | Fresh-context continuation brief; falls back to structured below the quality floor. |
| Unified runtime tasks | `runtime.unifiedTasks` | `true` | on | yes | Unified RuntimeTask tracking across subsystems, including the tasks of the Work place and operator interventions (cancel/pause/resume/retry). |
| Plugin lifecycle | `runtime.pluginLifecycle` | `true` | on | no | Plugin lifecycle events (loading, loaded, active, error, unloading, disabled, with the reason) for the runtime store's plugin view, automation triggers on plugin loaded or failed, and tracing. Read at each event. Off: plugins run the same and nothing is reported. |
| MCP lifecycle | `runtime.mcpLifecycle` | `true` | on | no | Automatic MCP reconnect: a server whose connect fails or whose process exits is reconnected with back-off (1 s doubling to 30 s, at most 5 attempts); after that it stays disconnected and a call to it says why and to run `/mcp reload`. Each server's state (connecting, connected, degraded, reconnecting, disconnected) shows in `/mcp servers`, the MCP workspace, the `mcp` tool and the health view. Read each time a server drops. Off: a dropped server stays down until `/mcp reload`. |
| Tool budget enforcement | `runtime.toolBudget.enforced` | `true` | off | no | Wall-clock cutoff (`runtime.toolBudget.maxMs`) plus post-hoc `[Over budget]` notes on completed calls exceeding `runtime.toolBudget.maxTokens`/`maxCostUsd`. |
| Overflow spill backend | `tools.overflowSpillBackend` | `ledger`/`diagnostics` | `file` | yes | The backend is chosen when the runtime starts; `file` is the stock behavior. |
| Output schema fingerprints | `tools.outputSchemaFingerprints` | `true` | off | no | `_meta` fingerprints on find/analyze/inspect results. |
| OpenTelemetry foundation | `telemetry.otelMode` | `in-process`/`remote-export` | `off` | yes | platform init; spans for LLM calls, turns, tool calls, agents, tasks, plugins, MCP servers, transport, permission checks, sessions, compaction and health cascades. A turn's model requests (`llm.request`) and tool calls sit under the turn span, and a permission check under its tool call; the provider client's own `llm.call` span (retries included) stands alone. The daemon's telemetry traces API lists these spans (the same ones a collector receives). |
| OTel remote export | `telemetry.otelMode` | `remote-export` | off | yes | OTLP/HTTP JSON export of spans (`/v1/traces`), periodic live metrics (`/v1/metrics`, interval via `telemetry.otlpMetricsIntervalMs`, default `60000`), and opt-in redacted structured logs (`/v1/logs` via `telemetry.otlpLogsEnabled` or `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT`). Endpoint precedence: `OTEL_EXPORTER_OTLP_{TRACES,METRICS,LOGS}_ENDPOINT` > `OTEL_EXPORTER_OTLP_ENDPOINT` > `telemetry.otlpEndpoint` (empty by default; warns `Set telemetry.otlpEndpoint or OTEL_EXPORTER_OTLP_ENDPOINT / OTEL_EXPORTER_OTLP_TRACES_ENDPOINT / OTEL_EXPORTER_OTLP_METRICS_ENDPOINT to export to your collector.` when none is set). Per-signal headers use `OTEL_EXPORTER_OTLP_{TRACES,METRICS,LOGS}_HEADERS` (else `OTEL_EXPORTER_OTLP_HEADERS`), and `service.name` uses `OTEL_SERVICE_NAME` (else `telemetry.otlpServiceName`, default `goodvibes`); decision-log export tunes via `telemetry.decisionOtlp*`. |
| Local provider context ingestion | `provider.localContextIngestion` | `true` | on | no | Provider-reported context windows for local models. |
| Provider optimizer | `provider.optimizerMode` | `manual`/`auto`/`pinned` | `off` | no | Capability-contract routing; pin via `provider.optimizerPinnedModel`. |
| Fetch sanitization | `fetch.sanitizeMode` | always active | `safe-text` | no | Content modes `none`/`safe-text`/`strict`; metadata blocking is absolute; private-network hosts a call writes are reachable when listed in `fetch.allowedPrivateHosts`; localhost asks once (`fetch.allowLocalhost`). |
| Token scope/rotation audit | `security.tokenAudit.enabled` | `true` | on (advisory) | no | Blocking requires `security.tokenAudit.managed` too. |
| Adaptive notification suppression | `notifications.adaptiveSuppression` | `true` | on | yes | Repeats of one notification (same domain, level and title) past `notifications.burstThreshold` in one collapse window go to the history without a toast; the window follows the print level. Read when the app starts. |
| Integration delivery SLO | `integrations.delivery.sloEnforced` | `true` | on | yes | Logs dead-lettered channel deliveries at error level as SLO violations and reports `sloEnforced` in diagnostics (retries and DLQ tracking stay active when off, logging at warn level); tunes via `integrations.delivery.*`. Read when the app starts. |
| Route binding | `integrations.routeBinding` | `true` | on | no | Durable conversation routes across channel surfaces. |
| Delivery tracking | `integrations.deliveryTracking` | `true` | on | no | First-class delivery attempts, retries, dead letters. |
| Automation | `automation.enabled` | `true` | on | no | Idles with a how-to-create-your-first-routine empty state until a routine exists. |
| Watcher trigger family | `watchers.triggers.enabled` | `true` | off | no | Stream watchers, model-free condition checks, and one-shot on-exit triggers over one supervision spine. Off by default because triggers launch and supervise real processes unattended; tunes via `watchers.triggers.*`. |
| Control-plane gateway | `controlPlane.gateway` | `true` | on | no | State snapshots, SSE/WS streams, control APIs; every streaming endpoint auth-gated, loopback bind. |
| Slack surface | `surfaces.slack.enabled` | `true` | off (needs credentials) | no | Capability always present; the adapter runs when enabled + configured. |
| Discord surface | `surfaces.discord.enabled` | `true` | off (needs credentials) | no | Same activation pattern as Slack. |
| ntfy surface | `surfaces.ntfy.enabled` | `true` | off (needs topic) | no | Same activation pattern. |
| Webhook surface | `surfaces.webhook.enabled` | `true` | off (needs target/secret) | no | Same activation pattern. |
| Home Assistant surface | `surfaces.homeassistant.enabled` | `true` | off (needs instance) | no | Same activation pattern. |
| Further message surfaces | `surfaces.telegram.enabled`, `.whatsapp`, `.signal`, `.msteams`, `.matrix`, `.mattermost`, `.imessage`, `.bluebubbles`, `.googleChat`, `.telephony` | `true` | off (need credentials) | no | Same activation pattern as Slack; inbound messages gated by the per-surface owner allowlist. |
| Web surface | `web.enabled` | `true` | on (loopback) | no | Served on the control-plane listener when `controlPlane.webui.serve` is true (announces its URL at start when served or `web.publicBaseUrl` is set); widen beyond loopback via `controlPlane.enabled` + `controlPlane.hostMode` / `controlPlane.host`. |
| Watcher framework | `watchers.enabled` | `true` | on | no | Idles with no watchers configured. |
| Service management | `service.enabled` | `true` | on | no | Install/start/stop/status verbs; promotes a compiled daemon to a system service automatically the first time it is idle unless `service.enabled` is false. |
| Daemon auto-update | `update.auto` | `true` | on | yes | Hourly release check, checksum-verified download, binary swap at a no-active-work moment, previous binary kept for one-command rollback; cadence via `update.intervalMinutes`. Read when the app starts. |
| Exec sandbox | `sandbox.enabled` | `true` | on (probe-gated) | yes | bubblewrap boundary on Linux, Seatbelt on macOS; honestly unavailable elsewhere; first contained run announces once. Turning it on takes effect at the next start. |
| Sandbox model judgment | `sandbox.judgment` | `annotate`/`auto-approve` | `annotate` (on) | no | Annotates escalation asks; `auto-approve` is a separate explicit opt-in. |
| Outbound relay | `relay.enabled` | `true` | on | no | No connection without an explicit `relay.url`; leave empty to stay LAN-only. |
| Agent context-window guard | `agents.contextWindowGuard` | `true` | on | no | Pre-call token estimation + compaction at `agents.contextCompactThreshold`. |
| Passive knowledge injection | `agents.passiveInjection.knowledge` | `true` | on | no | Hard-budgeted per-turn retrieval with visible turn records. |
| Passive code injection | `agents.passiveInjection.code` | `true` | off | no | Deliberately opt-in; shares the knowledge budget and relevance floor. |
| Paired phone capabilities | `device.capabilities.mode` | `ask-every-time`/`honor-grants` | `honor-grants` (on) | no | A paired phone as a tool (camera, screen, location, clipboard, device commands) over the peer transport. Every capture asks first; "always allow" writes one revocable per-capability grant with TTL and count caps. Tunes via `device.*`. |
| Wake-word detection | `voice.wake.enabled` | `true` | off | no | On-device `hey goodvibes` wake detection; see [Wake-word model](./wake-word-model.md). |

`permissions.tools.<name>` set to `deny` blocks that tool in every mode except `yolo`. The values `allow` and `prompt` are read only without a decision model (when the decision model is not in use); otherwise the mode and the stakes reading decide whether a call asks. See [Tool safety](./tool-safety.md) and [Security](./security.md#the-gate) for how permission decisions are evaluated.

## Recommended host profiles

Stock defaults already include sanitized fetch, the exec sandbox where the
host probe passes, adaptive notification suppression, session compaction, the
loopback web surface, and advisory token auditing. Profiles below show
deliberate deviations.

Hardened browsing / adversarial web content:

```json
{
  "fetch": { "sanitizeMode": "strict" },
  "permissions": { "mode": "ask-me" }
}
```

`ask-me` asks only for dangerous actions and owner-only decisions. To forbid a tool outright, set `permissions.tools.<tool>` to `deny`.

Minimal local-only host (no serving, no automation):

```json
{
  "web": { "enabled": false },
  "automation": { "enabled": false },
  "watchers": { "enabled": false },
  "service": { "enabled": false },
  "controlPlane": { "gateway": false }
}
```

Headless automation with tool budgets (wall-clock cutoff and post-hoc cost notes):

```json
{
  "runtime": { "toolBudget": { "enforced": true, "maxMs": 600000, "maxCostUsd": 5 } },
  "tools": { "outputSchemaFingerprints": true },
  "permissions": { "mode": "jev-decides" }
}
```

## Defaults report

`bun run flags:graduation` (and the `flags.graduation.report` operator verb)
prints the feature defaults report: every capability's current default, its
default-disposition state, and whatever real validation evidence exists. It
exits non-zero while any capability sits judged-ready without either flipping
on or recording a dated hold. It is a report run when reviewing defaults, not a
step of `release:verify`.
