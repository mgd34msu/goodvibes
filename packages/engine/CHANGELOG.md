# Changelog

## [3.11.1] - 2026-12-10

### Changed

- **Temporarily disabled Antigravity (`agy`) harness across all surfaces to protect users from Google account bans:**
  Added a centralized pause switch (`ANTIGRAVITY_HARNESS_PAUSED`) across read-only discovery, ACP host discovery, per-provider routing, `HostedHarnessManager`, `AcpBridgeHarnessSession`, `AcpHostService`, `HostedHarnessProviderService` (auth/quota/models), control-plane `harnesses.*` routes, WebUI, and GoodVibes Desktop. Antigravity is hidden from harness pickers and subscription settings, never discovered or spawned, and any legacy persisted `antigravity` configuration safely falls back to GoodVibes Native while explicit selection or auth attempts fail closed with `HARNESS_DISABLED`.
- **T3-parity Claude Code & Muse Code subscription harnesses:**
  Added full T3-parity subscription support for Claude Code (`@anthropic-ai/claude-agent-sdk` over local `claude` CLI with in-app OAuth sign-in, live 5-hour/weekly quota limits, dynamic model & effort discovery, and mid-turn steering) and Meta AI's Muse Code (`@muse-code/sdk` MSP over local `muse serve` with Meta-only routing and live quota tracking).
- **GoodVibes Desktop visual polish, full operator RPC coverage & clean Fleet defaults:**
  Polished GoodVibes Desktop to match WebUI's layout, typography, popover anchoring, and 176 contract-verified daemon RPCs, and hid always-on background platform services (`Daemon heartbeat`, `CI watch poller`, `Runtime heartbeat`, `Code index`) and dormant schedules from Desktop Fleet counts, Fleet Drawer, and Work views by default behind an opt-in `"Background services"` disclosure toggle while keeping active work, open external/hosted CLI harnesses, and unhealthy services immediately visible.

## [3.11.0] - 2026-12-09

### Added

- **GoodVibes Desktop (`goodvibes-desktop`, native Rust + GPUI app):**
  Shipped the native Rust + GPUI desktop client (`products/desktop/`, built and published alongside `goodvibes-daemon`, `goodvibes`, `goodvibes-agent`, and WebUI for `linux-x64`, `linux-arm64`, `darwin-x64`, and `darwin-arm64`) with full WebUI visual and feature parity: 89 contract-verified daemon operator RPCs, dual-lane SSE streaming, Markdown + monospace syntax-highlighted code blocks, searchable 10,700+ model/effort picker, live Fleet Process Tree, Git Diff + Checkpoints + Rewind, Approvals, embedded PTY terminal, Work/Library/Personal/Places views, `Ctrl+K` Command Palette, 12-topic Settings dialog, and per-provider concurrent CLI harness controls.
- **Direct Claude Code CLI subscription harness (`claude-cli`) & concurrent per-provider harness routing (`provider.harnesses`):**
  Replaced `@anthropic-ai/claude-agent-sdk` (API-key SDK) with a direct bidirectional NDJSON stdio adapter (`claude-cli`) that drives the user's locally installed `claude` CLI binary directly (`--print --output-format stream-json --input-format stream-json --verbose --include-partial-messages --permission-prompt-tool stdio --max-turns <n>`, never `--bare`), stripping `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL`, and nested host variables so the user's Claude subscription sign-in (`claude auth login`) owns authentication. Added daemon-owned `provider.harnesses` so operators can run multiple subscriptions concurrently in the same workspace and fleet (for example OpenAI in GoodVibes Native, Claude in Claude Code CLI, and Gemini in Antigravity `agy acp`) with GoodVibes Native always as the default and hard cross-provider refusal guards (`CrossProviderHarnessMismatchError`) blocking any mismatched vendor routing.

## [3.10.1] - 2026-12-06

### Fixed

- **Fleet notification flood on lazy project attach & child-agent push spam:**
  Added a module-internal source-seeding channel (`source-seed-bus.ts`) between `ProcessRegistry.attachNativeFleetSource` and `attachFleetEmitBridge` so pre-existing historical terminal contracts loaded from disk when a project first runs work are seeded silently instead of emitting `FLEET_NODE_STARTED` + `FLEET_NODE_FINISHED` bursts. Scoped seeding strictly to newly attached managers with `try/catch` protection, unwrapping `withFleetArchive` wrappers, added `completedAt` fallbacks for historical terminal contract/group/unit nodes, and suppressed `PushService.attachCompletionSource` desktop pushes for child workers (`parentId` set, including contract planner, owner, and unit agents) using a single shared fleet bus subscription with raw-metadata parent fallback so each completed contract fires one notification instead of fanning out per worker.
- **In-process native authority lock self-deadlock on parallel contract units & duplicate failure ledger writes:**
  Changed `insideNativeAuthority` in `pairing-native-continuations.ts` to track a per-hold active token (`{ owner, active }`) acquired and released atomically in one `finally` block inside `serializeNativeAuthority`, shared across both `withNativeAuthority` and `withNativeContinuation`, and added `exitNativeAuthorityScope` + a launch barrier in `runner-durable.ts` (`launchDurable` / `withCurrentDurableExecution`) so detached background contracts and concurrent parallel units wait their turn on `nativeAuthorityTail` instead of colliding on `pairing-tokens.json.lock` (`PairingTokenStoreBusyError`). Fixed `runner-lifecycle.ts`, `store-native-work-execution.ts`, and `native-execution.ts` to populate `contract.statusLine` before `CONTRACT_STATUS_CHANGED` and deduplicate `native-failed:<key>` ledger reports.
- **Unified OpenAI subscription & API model lists, catalog sync, and capability-tier pricing:**
  Removed the split `openai.subscription.json` cache and `subscriptionModels` route pre-filter in `OpenAIProvider` so ChatGPT subscription and OpenAI API share one unified `provider-models/openai.json` list, consistent `resolveEffortForRequest` reasoning controls across `openai.ts` and `openai-codex.ts`, and `cacheKey`-aware `LiveModelListings` borrowing. Excluded `SIGN_IN_CATALOG_IDS` (`openai-codex`) at catalog ingestion (`updateCatalogState`), fixed `route-planner.ts` (`factsFor`) to resolve published API list prices (`signInRoute: null`) for capability tiering so subscription and API classify the same model identically, fixed MIME-type `image/*` multimodal detection in `model-catalog.ts` and `model-catalog-synthetic.ts` (and `text/*` in `model-catalog-facts.ts`), preserved reasoning capability for configured-model fallbacks (`gpt-6.2-sol` and family specs in `reasoning-effort-families.ts` / `registry-selection.ts`), and adopted newer on-disk `model-catalog.json` caches automatically before routing delegated work (`refreshCatalogWhenDue` / `adoptNewerCatalogCache`).

## [3.10.0] - 2026-12-06

### Added

- **Daemon `ps` CLI suite across `goodvibes-daemon ps`, `goodvibes ps`, and `goodvibes-agent ps`:**
  Added a pure Unix-style daemon process manager with tree (`├─`/`└─`) and flat (`--flat`) listings, `--wide`/`-w` (`MODEL`/`COST`), `-q`/`--quiet` ID piping, `--all`/`-a` (completed/archived), `--orphaned`, `--hung`/`--stalled`, `--project`, `--kind`, `--machine`, `--sort`, `--watch` (in-place TTY or NDJSON with `--json`), and `--json`. Added `ps inspect <id-or-prefix>`, `ps stop <id-or-prefix...>` (`--no-cascade`), `ps clean` (`--dry-run`, `--orphaned`, `--hung`, `--stalled-for`, `--project`, `--kind`, `--include-detached`, `--json`), and `ps wait <id-or-prefix>` (`--timeout`, exit 124 on timeout), with unique short ID prefix matching and a one-line live `jobs:` summary inside `goodvibes-daemon status`.
- **Machine and client-process origin provenance (`ProcessOrigin`) & PID-reuse-safe `origin.alive`:**
  Stamped sanitized `x-goodvibes-client-{program,pid,host,started-at}` headers across TUI, Agent, Daemon CLI, and WebUI (including IPv6 hostnames), persisted `clientOrigin` across contracts, agents, and hosted sessions, exposed `daemon: { host, pid, version, startedAt }` and live `origin.alive` on `fleet.snapshot` / `fleet.list` / `work.list` / `sessions.hosted.*`, and surfaced calm `Started from` / `Project` details in TUI Agents, Agent WorkBoard, daemon agent tabs, and WebUI Work views.
- **Safe daemon-side `fleet.clean` RPC and complete operator/LLM documentation:**
  Added the cataloged `fleet.clean` method with symmetric protections for standing daemon kinds (`schedule`, `trigger`, `hook-action`, `watcher`, `observed-external`, `code-index`), human-attention waits (`awaiting-approval`, `needsAttention`), detached/`survive`-policy sessions (including ancestor and live-descendant cascade guards), dependency-blocked contract groups/units, non-admin ownership/cascade scoping, and remote non-loopback `host`/`pid` spoofing prevention across HTTP and WebSocket auth refreshes.

### Fixed

- **Healthy long-running contract stall liveness in fleet adapters:**
  Advanced `currentActivity.at` on `contract`, `contract-group`, and `contract-unit` fleet nodes from the latest live owner, planner, and unit activity timestamps (instead of freezing at `contract.createdAt`), preventing healthy contracts running longer than 5 minutes from falsely showing a stall badge or matching hung-job cleanup.
- **Shell parser, permission gate, and hosted CLI harness security hardening:**
  Failed closed on truncated `command-walk.ts` ASTs (>1,024 tokens) across `never-run`, `unrecoverable-commands`, `send-recipients`, and `sandbox-policy`; handled Bash `for ((...)) { ...; }` brace-body loops across all three shell parsers; closed `xargs`, `parallel` (`--replace`, `--colsep`, `{1} {2}`, stdin `inputArgs`), and `find -exec` placeholder bypasses; hardened AWK (`stripAwkLiteralsAndComments`, `ARGV`/`SYMTAB`/`FUNCTAB`/`ENVIRON`/`@fn`), Bash arithmetic/empty-expansion splicing, Git execution config/env keys (`hook.*.command`, `gpg.ssh.defaultKeyCommand`, `core.alternateRefsCommand`, `remote.*.vcs`, `GIT_CONFIG_GLOBAL`, `GIT_CONFIG_SYSTEM`, `GIT_SEQUENCE_EDITOR`), `mosh` long options, Docker `--mount` CSV quotes, `send-recipients.ts` (`endpointRecipients`, `curl --no-head`/`--url-query`/`--expand-*`/bundled `-s:`, `wget --no-spider`, HTTPie `:=@`/`bcc[]=`), `PrefixRule` (`consumeShellWordFrom`, `case` body subshells, `f()case`, `coproc NAME(...)`), `PathScopeRule` (`edits[]`/`files[]` working-dir resolution), `policy-impact.ts` port preservation, hosted harness `cwd`/`working_dir`/`commands[]`/`args` normalization (`approval-router.ts`, `codex-adapter.ts`, `opencode-adapter.ts`, `runtime-graph.ts`, `client-services.ts`), and `utils/redaction.ts` `Bearer` overlap/ReDoS protection.
- **Capabilities, ecosystem, bundle, and worktree trust hardening:**
  Required owner-only and `loosens-a-protection` gating for `mcp.add` (`scope: 'global'`), `marketplace.rollback`, `plugin.enable`, and `plugin.trust-key`; closed `marketplace.receipt` (`inspectInstalledEcosystemEntry`) path traversal and `previousReceipt` arbitrary host backup exfiltration/cross-scope pruning in `catalog.ts`; hardened `bundle-archive.ts` against `././` tar aliasing and PAX overrides; enforced `https://`-only SSRF/DNS validation on `git` bundle sources in `bundle-pin.ts`; suppressed auto-derived lockfile install commands in untrusted/restricted worktrees and wired `admitWorktreeSetupCommand` + credential-scrubbed env; fixed non-repeating fixed-choice `\n` splitting in `capabilities/validate.ts` and multi-path newline splitting in `capabilities/risk.ts`; and hardened multi-recipient splitting in `security/content-taint.ts`.
- **Daemon, trigger, email, voice, and protocol reliability & ReDoS hardening:**
  Upgraded `triggers/validation.ts` to full ECMAScript escape/Unicode/modifier/lookaround linearity with bounded connected-component `ambiguousFactor` and guarded `triggers/extract.ts` against prototype-chain keys; eliminated quadratic ReDoS in `duckduckgo.ts`, `browser-failure-reading.ts`, `console-flow.ts`, `marketplace-listing-reader.ts`, `calendar-composition.ts` (`joinIcs`), and trailing-quantifier helpers across the engine; failed closed on truncated `Authentication-Results` headers in `imap-headers.ts` and implemented full RFC 8601/5322 clause/comment/quote parsing in `sender-authentication.ts`; fixed UTF-16 surrogate pairs in IMAP quoted-printable/RFC 2231 decoders, single-pass HTML/XML entity decoding, and Unicode case-folding offset shifts; awaited stream retirement across `push-to-talk.ts`, `wake/listener.ts`, and `noise-suppression.ts`; tightened `0o700`/`0o600` permissions on SQLite snapshots, daemon bootstrap/logs/PIDs, payment card store, and fold markers; hardened Windows `service-manager-templates.ts` quoting and secret redaction; and guarded `Object.prototype` lookups in provider stop-reason maps and MCP HTTP header validation.
- **WebUI, Terminal-Shell, TUI, and Agent twin isolation, sanitization & FIFO safety:**
  Fixed `WakeHost.applySettings` queued-step race, `owner-approval.ts` cross-account `'left'` leak, `useVoice.ts` premature `MicArbiter` lease release, `ChatView` cross-session isolation (`retryAfterModelRef`, `slashSendWaiting`, `MicButton`), `PaymentWindows.tsx` Condition 5 CVV guards, `useChatSearch` load-more generation races, `vite.config.ts` `/logout` proxy, and `public/sw.js` `push` / `notificationclick` handling. Closed OSC/CSI/C0/C1/bidi terminal escape injection across fullscreen `DiffEngine.diff`, `inline-renderer.ts`, `inline-images.ts`, `cluster-render.ts`, `buildOsc9`, `places/`, `scriptable-statusline.ts`, and CLI inspection commands (`plugin`/`hooks`/`doctor`/`skills`/`import`); added `O_NOFOLLOW` + git-dir validation to `ensure-goodvibes-gitignore.ts`; recorded in-process `google action:"calendar.list"` events in `UntrustedContentLedger`; replaced blocking `readFileSync` on workspace/repo paths with `O_NONBLOCK` + `fstatSync().isFile()` to prevent FIFO hangs; and completed repo-wide `Object.prototype` lookup/counter hardening across WebUI, Terminal-Shell, TUI, and Agent.
- **Nix, CI, installer, static gates & documentation alignment:**
  Passed `--no-env-file --config=/dev/null` in `flake.nix`, restricted `.github/scripts/require_green_ci.py` to non-PR CI runs, expanded `credential-scope:check` repo-wide, wired `generateFoundationIoEntries({ check: true })` and cwd-independent `generate-command-actions.ts` into `check-contract-artifacts.ts`, fixed `check-exports-coverage.ts` exact module-root matching, protected `RUNTIME_ASSETS` (`browser-host.mjs`) in `build.ts`, auto-discovered all browser-safe exports in `browser-compat-check.ts`, fixed `scripts/install.ts` `ready()` when WebUI is disabled (`webuiLeftOff`), and aligned all hand-written docs (`security.md`, `secrets.md`, `tools.md`, `pairing.md`, `defaults.md`, `relay-zero-knowledge.md`, `automation.md`, `docs/llms/*.md`, TUI/Agent/Daemon docs) with live code.

## [3.9.2] - 2026-12-05

### Added

- **Live daemon planning & finalizing sub-phases, active child projection, and `fleet.steer`:**
  Emitted live transient `planningPhase` labels across planning (`Shaping request`, `Indexing repository`, `Selecting planner model`, `Planning`, `Repairing plan`, `Checking plan with Jev`, `Confirming plan with Jev`) and finalizing (`Running group checks`/`Running verification gates`, `Reviewing deliverable evidence`, `Checking deliverables with Jev`, `Reviewing final answer with Jev`, `Synthesizing final answer`, `Merging worktree`/`Committing changes`). Attached per-project native work `AgentManager`, `AgentMessageBus`, and `ContractRunner` into the daemon `ProcessRegistry` (linking planner agents to `contract:<id>` and projecting safe attribution fields on `fleet.snapshot`), populated live `activeChildren`, `recentActivity`, `lastActivityAt`, and step `agentId`/`model`/`activity` in `work.list`, and added the cataloged `fleet.steer` operator method with 20,000-character input bounds and `woke` wake reporting.
- **First-class daemon agent tabs, per-agent steering, clickable activity rows, and bottom-bar discoverability across TUI, Agent, and WebUI:**
  Promoted live daemon child agents (planner and running contract units) directly into top session tabs with live telemetry, rolling activity feeds, and direct `fleet.steer` / `fleet.observed.steer` / `fleet.stop` controls from the composer and `Agents`/`WorkBoard` modals. Suppressed the redundant `general` contract-wrapper tab whenever live daemon child tabs are active and no owner action is waiting, disabled direct wrapper input with honest guidance when opened manually, made every planner/child/step row clickable in `main` and agent views, added a live clickable `[<key>] agents (<N>)` (with stalled indicator) pill to the bottom status bar in TUI and Agent, and wired multi-project `work.list` active agents and recent activity feeds into WebUI's Work views.

### Fixed

- **Honest stall detection for delegated daemon work:**
  Stopped false local 20-second `stalled` badges while daemon planners or workers are actively streaming or running tools by basing wrapper liveness on real daemon child/work activity timestamps (`lastActivityAt`), removing synthetic client-local progress heartbeats, adding a bounded 45-second quiet refresh watchdog, and reporting `awaiting-approval` when work is waiting on the owner.
- **Read-only contracts on dirty repositories, `original-obligation-coverage` fix spirals, and failure output preservation:**
  Ordered request shaping before worktree capture so read-only contracts (`forbids_writing`) run in parallel directly against the live checkout (preserving dirty and untracked diffs without worktree isolation or writer-lock contention, while honoring explicit `isolation: 'worktree'` across restarts via persisted `requestedIsolation` and documenting synthetic dirty-snapshot provenance in worktree briefs). Added a 1-round stall guard for repeated `original-obligations`-only deliverable failures and propagated completed drafted output (`partialOutput`) end-to-end through `work.list` into `record.fullOutput` on failed delegated work instead of discarding it.
- **Bounded per-unit `unit-judge` nudge loops and `judgmentCallBudget` enforcement:**
  Changed `contract.maxNudgesPerUnit` (`6`) and `contract.evidenceNudgeLimit` (`3`) defaults from unlimited `0` to finite bounds, hardened `detectStall` with per-round high-water standing so oscillating quality findings or flickering criteria cannot reset the stall streak indefinitely (while keeping fresh-worker resets intact), and enforced `judgmentCallBudget` directly inside unit check hooks.
- **`find` (`mode: "content"`) Bun `Worker` hang elimination:**
  Wired Bun Web `Worker` `'close'` handling with idempotent listener/Blob cleanup and race-free `attach()`/`detach()` lifecycle in `regex-admission.ts` (`admitRegex` and `createSharedRegexTester`), and enforced bounded per-operation regex deadlines (`DEFAULT_FIND_REGEX_TIMEOUT_MS = 30_000`) plus `timeout_ms` budget signal propagation across `find` `content`, `files`, `symbols`, and `ripgrep`.

## [3.9.1] - 2026-12-05

### Added

- **Full MCP & OAuth RFC compliance (RFC 9728, 8414, 9207, 8707, 7636, 7591, CIMD, 9700, MCP 2025-11-25 / 2026-07-28):**
  Added automatic OAuth token refresh (`refreshMcpOAuthTokens`) with RFC 8707 `resource` indicators, issuer/resource binding, in-process single-flight dedupe, cross-process file locking, and live mid-session header updates across connect, `tools/list`, `getToolSchema`, and `tools/call`. Added HTTP `403 insufficient_scope` step-up scope-union handling with bounded retry caps, CIMD (`clientMetadataUrl`) URL validation and MCP 2025-11-25 registration precedence (pre-registered → CIMD → DCR), RFC 7591 `client_secret_basic` / `client_secret_post` support and `redirect_uris` verification, server-specific OAuth callback paths (RFC 9700 §4.4.2.2), non-blocking `POST /api/mcp/servers/{serverName}/oauth/authenticate` begin flow + 4 cataloged MCP admin operator methods (`mcp.tools.drifted.list`, `mcp.servers.tools.repin`, `mcp.servers.oauth.discovery.get`, `mcp.servers.oauth.authenticate`), `WWW-Authenticate: Bearer` on daemon MCP `401`s, and `2026-07-28` `server/discover` `supportedVersions` + header consistency (`-32020`/`-32022`).
- **Model-pool output cost caps (`agents.modelPool.maxOutputCostUsdPerMTok`) and EV-gated prompt-cache warming:**
  Added optional per-pool/per-entry `maxOutputCostUsdPerMTok` failing closed on unknown/non-finite output pricing, EV-gated prompt-cache warming with real `cacheRateMultipliers`, Anthropic `budget_tokens` replayability protection (`unreplayable-thinking`), consecutive miss-streak auto-disable (`miss-streak-disabled`), byte-identical static system prompt warming, and TUI `getDynamicSystemPrompt` static/dynamic splitting.
- **Live `--ssh` PTY execution and remote stdio MCP forwarding:**
  Wired `installSshToolOverrides()` `exec` with `interactive: true` through `client.openPty()` (with `timeout_ms`, output byte caps, and single-prompt admission) and wired `McpRegistry.setRemoteStdioSpawner()` end-to-end across TUI and Agent (deferring TUI startup MCP connection when `--ssh` is set, omitting local `cwd`/`process.env`/local sandbox, and buffering early frames/exits).

### Fixed

- **Codemode Worker-thread isolation (`tools/codemode/sandbox-worker.ts`):**
  Moved QuickJS-WASM execution off the host main thread into a Bun `Worker` with `SharedArrayBuffer` / `Atomics` interrupt signaling so tight JS/microtask loops cannot freeze the daemon/TUI/WebUI event loop, with fail-fast `DataCloneError` handling, post-interrupt `store` write guards, OOM pending-job settlement, and clean compiled-binary fallback.
- **Sessions, SessionTree, and Rewind reliability (7 fixes):**
  Locked `SessionManager.rename()` against concurrent holders without falsely refusing unlocked externally-updated sessions; hardened `SessionManager.delete()` multi-holder ownership and journal lookup ordering; fixed `SessionManager.readSearchable()` to skip `removed: true` rows and extract multimodal text; preserved `activeLeafId` on `SessionTree.append({ type: 'label' })`, honored `firstKeptEntryId` (with legacy pre-3.9.1 dedupe) and projected `branch_summary` in `SessionTree.getMessages()` + `ConversationManager.findLeafBeforeRemovedMessages()`, preserved label descendants & orphaned entries in `getTreeView()`, and made `UnifiedRewindService.applyNow({ scope: 'both' })` refuse unmatched/missing halves pre-mutation and roll back workspace files cleanly (clearing stale receipt counters and recording `outcome: 'error'`) when conversation rewind fails.
- **MCP security & RFC fail-closed hardening:**
  Fixed RFC 8414/7636 PKCE `code_challenge_methods_supported` to fail closed when omitted, enforced RFC 9207 `authorization_response_iss_parameter_supported` fail-closed + error-response `iss` validation, prevented `oauth-local-listener` `closeAllConnections()` from racing response flushes, enforced unconditional loopback `Host` validation in `checkMcpOrigin()`, added SSRF (`checkDestination` + `pinnedFetch` + `redirect: 'manual'` + `isCloudMetadataAddress` blocking `fd00:ec2::254` and IPv4-mapped/NAT64/6to4 `100.100.100.200`), preserved `title`/`outputSchema`/`annotations.title`/`_meta` in MCP tool-pinning hashes while flagging post-initial added tools as drift, and routed unsupported HTTP methods on `/mcp/sse` and `/mcp/messages` to `405`.
- **NixOS sandbox compatibility, metrics hygiene, and repo-wide `any:check`:**
  Added `/nix/store` read-only bind in `sandbox-bwrap.ts` and `/nix/store/` + `/run/current-system/sw/bin` resolution in `egress-proxy.ts`, hardened `flake.nix` (`cp -a` symlink preservation, `doInstallCheck`, supported platforms), added `Number.isFinite` guards and `.total` rollups in `metrics.ts`, wired local TUI `/undo rewind` accounting + crash-safe `syncAfterSnapshot` persistence, widened `any:check` across all packages and products, and added product-local risk tests for TUI and WebUI.

## [3.9.0] - 2026-12-05

### Added

- **Settings menu overhaul across TUI, Agent, and WebUI:**
  Replaced the 7 legacy buckets with 12 clear domain categories with muted scope lines (`Look & Feel`, `Models & Routing`, `Safety & Sandbox`, `Tools & Agents`, `Sessions & History`, `Memory & Profile`, `Voice & Audio`, `Channels & Mail`, `Schedules & Alerts`, `Network & Devices`, `Payments & Spend`, `Daemon & Telemetry`), rewrote 162 prose/question labels into concise subject-first plain English, surfaced the focused config key and owning store quietly at the top of the help pane, and decomposed `settings-screen/screen.ts`.
- **ToS-safe native CLI harness hosting (`provider.harness` in Settings → Models & Routing + WebUI chat picker):**
  Added hosted CLI harness adapters for Claude Code (`@anthropic-ai/claude-agent-sdk`), Codex (`codex app-server`), Antigravity (`agy` via ACP), OpenCode (managed local `opencode serve` on `127.0.0.1` with ephemeral per-process Basic-auth password and automatic `opencode acp` fallback), and generic ACP CLIs (Cursor, Kiro, Pi, Claude ACP). Enforced hard anti-ban invariants (zero vendor credential harvesting, zero proxy/MITM, stripped nested-session env vars, honest `GoodVibes` identity, bounded turn/429 handling), bridged approvals into GoodVibes's `PermissionManager` / `ApprovalBroker` (honoring `never-run` and `MODEL_NEVER` across every mode), exposed `harnesses.list` and `harnesses.select` daemon routes (with session ownership, busy checks, and `loosens-a-protection` risk classification), wired `Session harness` into **Settings → Models & Routing** across TUI/Agent/WebUI and WebUI's interactive Chat `HarnessPicker`, and kept GoodVibes's native OpenAI Codex OAuth flow intact with `'goodvibes'` identity cleanup.
- **Universal MCP interoperability (client and server across every protocol flavor):**
  Completed full MCP protocol revision parity (`2024-11-05`, `2025-03-26`, `2025-06-18`, `2025-11-25`, `2026-07-28`) across stdio, Streamable HTTP (`GET`/`POST`/`DELETE` + stateful `Mcp-Session-Id` + `Last-Event-ID` replay + `POST /mcp` SSE streaming), and legacy `2024-11-05` HTTP+SSE (`GET /mcp/sse` + `POST /mcp/messages` server endpoints and automatic client fallback). Added RFC 9728/8414/7591 OAuth discovery, PKCE + DCR sign-in, origin-verified stored Bearer token injection, canonical SHA-256 tool-schema rug-pull pinning, and interactive **Sign in (OAuth)** (`ctrl+o`) and **Approve updated tools** (`ctrl+p`) controls right inside the `/mcp` workspace menu.
- **Multiplexed SSH runner (`--ssh`) and unified SSH / Tailscale / cluster node discovery:**
  Upgraded `--ssh` to a multiplexed concurrent Python3 JSON-RPC shim with bounded streaming `exec/chunk`, remote process-group cancellation, real PTY allocation, remote stdio MCP forwarding, lock-free signal handling, `.goodvibes` cwd confinement, and case-insensitive dynamic-linker env stripping. Added `discoverRemoteNodes()` + `remote discover [--json]` merging `~/.ssh/config`, Tailscale peers, and live daemon/cluster peers.
- **Deferred UX upgrades and live production fixes:**
  Added guided HTTPS enablement (`WEB-W3`) on `webui enable --lan` / `pair --lan`, consolidated Agent setup preflight (`setup preflight`/`status`, first-run, `/setup`), and inline compaction restore cards across TUI, Agent, and WebUI. Fixed live nested subagent/contract progress visibility in both the main activity tree and Agents tab, eliminated ~45% idle-wait CPU burn (copy-on-write `TerminalBuffer`, throttled live rebuilds, cached `readKeptBranch`, `SessionUnionCache` backoff/`AbortSignal`), settled dead/aborted `"needs you"` tasks to `failed` with automatic approval retirement, and rendered mid-turn queued user prompts visibly immediately upon submission.
- **Plugin QuickJS-WASM bridge parity, Ed25519 code-byte signing, and `codemode` hardening:**
  Brought `limited`-tier QuickJS-WASM plugins to parity across `registerProvider`, `registerVirtualModel`, `registerGatewayMethod`, and `registerChannelPlugin` with bounded streaming inbound bodies, per-invocation deadlines, and idempotent handle cleanup. Extended Ed25519 plugin signing/verification from manifest-only to cover canonical SHA-256 `codeDigests` across executable/config plugin files in a single-pass TOCTOU-free snapshot. Hardened `codemode` with `safeDumpQuickJS` prototype-key sanitization across every bridge callback and `SessionTree` store, error/abort output budgets, total image byte caps, spill-file teardown GC, timeout `signalOverride` propagation, and tool-gate routing for `models.classify` and `models.generateImages`.
- **Managed local Piper TTS for `linux-arm64` and `darwin-arm64`, pinned Nix `flake.lock`, and expanded multi-language SWE evals:**
  Extended statically SHA-256 pinned Piper TTS provisioning to `linux-arm64` and `darwin-arm64` (with `DYLD_LIBRARY_PATH`/`LD_LIBRARY_PATH` runtime setup and tar symlink confinement; managed Whisper STT remains statically pinned on `linux-x64` with clear `voice.local.sttBinary`/`voice.local.sttModelPath` guidance on arm64 until arm64 bundles are published). Committed a real pinned Nix `flake.lock` v7 and offline-safe `flake.nix`. Expanded `packages/engine/eval/tasks/` from 15 to 27 multi-language SWE tasks (TypeScript, Python, Shell, SQLite SQL, YAML), preserved token/cost telemetry in `taskSuiteAsEvalSuite()`, and made `defaultShellVerifier` fail closed when OS containment is unavailable.

### Changed

- **Engine architecture, zero runtime import cycles, god-file decomposition, and TUI↔Agent deduplication:**
  Eliminated all 16 runtime import cycles across `errors/src`, `daemon-api/src`, and `platform/src` and gated 0 cycles in `architecture:check`. Decomposed 19 large runtime modules into cohesive domain files and collapsed shared TUI↔Agent twins into `packages/engine/terminal-shell/src/`.
- **Prompt-cache stability and Agent system prompt diet:**
  Trimmed `GOODVIBES_AGENT_OPERATOR_POLICY` and `AGENT_CONVERSATIONAL_CAPTURE_POLICY` (~61% smaller), split static cached system prompts from dynamic per-turn suffixes (`rankMemoryForTurn`, `activeOccasionPrompt`), changed default `cache.stableTtl` from `'1h'` to `'5m'`, wired inline mid-conversation thinking-effort markers across Anthropic and OpenAI, and promoted `codemode` to core (gated on `tools.codemode.enabled`).
- **Containment, cost cap, OAuth, ANSI sanitization, OTLP telemetry, and passive Jev calibration:**
  Migrated the remaining 8 uncontained spawn files through `spawnContained` (reducing `PRODUCT_PROGRAM_SPAWN_FILES` from 78 to 70 and stripping dynamic-linker env vars unconditionally for untrusted origins). Enforced `agents.modelPool.maxCostUsdPerMTok` (failing closed on unpriced metered models and handling colon-bearing model IDs). Enforced `requireIssuer: true` and duplicate `state`/`code` rejection across Google, Calendar, and OpenAI OAuth flows with deferred HTTP 200 callbacks. Unified ANSI sanitization onto one shared fixed-point VT500 sanitizer in `@goodvibes/engine/contracts`. Propagated W3C `traceparent`/`tracestate` through `fetch-with-timeout.ts`, `egress-proxy.ts`, and `@goodvibes/judgment`, bounded sparse-array/DAG redaction in both sync and async paths, expanded genuine passive live `recordDecisionTruth()` coverage (zero forced HITL), removed the unused standalone HTML transcript fallback, and enforced `0o600` session export permissions.

## [3.8.0] - 2026-12-03

The full write-up is in
[docs/releases/3.8.0.md](https://github.com/mgd34msu/goodvibes/blob/v3.8.0/docs/releases/3.8.0.md).

### Added

- **Host-side sandbox egress proxy and secret injection (`sandbox.egressDomains`, `sandbox.secretInjections`):**
  Added an ephemeral host-side HTTP/CONNECT and host-terminated TLS gateway (`/__gv_https__/`)
  egress proxy with fail-closed domain allowlists, pinned-DNS SSRF/private-IP blocking, and
  host-only `SecretStore` credential injection so sandboxed processes never receive raw API keys.
  Bridged into Linux `bwrap --unshare-net` via a read-only Unix domain socket and loopback relay,
  and into macOS Seatbelt via per-command `(allow network-outbound (remote tcp "localhost:<port>"))`,
  never enabled on read-only third-party turns.
- **Strictly user-owned OTLP telemetry overhaul, W3C cross-surface tracing, and expanded instrumentation:**
  Kept remote telemetry `off` by default with zero vendor/creator endpoints; added user config keys
  (`telemetry.otlpEndpoint`, `telemetry.otlpLogsEnabled`, `telemetry.otlpMetricsIntervalMs`,
  `telemetry.otlpServiceName`) alongside `OTEL_EXPORTER_OTLP_*` env vars; wired live `platformMeter`
  periodic export + shutdown flush to `/v1/metrics`; added opt-in redacted non-recursive `/v1/logs`
  export with active `traceId`/`spanId` correlation; wired native W3C `traceparent`/`tracestate`
  propagation through `transport-core`, daemon HTTP ingress, and MCP HTTP without `@opentelemetry/api`;
  and added spans and low-cardinality metrics for Jev judgment/truth, sandbox/egress proxy, codemode,
  and Streamable HTTP `/mcp`.
- **OS-aware MCP containment (`auto`), remote peer sandboxing, plugin hook disclosure, and `--inline` per-line diff:**
  Defaulted `sandbox.mcpIsolation` to OS-aware `'auto'` (containing stdio MCP servers on Linux
  `bwrap` and macOS Seatbelt with safe OS toolchain/cache paths, hidden home secrets, `network: 'on'`,
  and per-server `sandbox` config/opt-out in `mcp.json`); routed remote `local-process` peer execution
  through workspace `runContained`; added plain-English plugin hook/capability disclosure notices on
  inspection, enable, and trust promotion; added passive measurement-only owner truth notes on existing
  Jev decision overrides (zero extra HITL); hardened Google loopback & calendar RFC 9207 `iss` checks,
  `0o600` transcript writes, redacted standalone HTML export, and remaining codemode `safeDumpQuickJS`
  + error-path output budgets; consolidated shared wake-setup code into `terminal-shell`; and added
  per-line diffing inside `--inline` (`InlineViewportRenderer`) while leaving the custom fullscreen
  compositor untouched.
- **Measurement-only live Jev truth notes and 15-task pass@k eval suite:**
  Wired passive owner-feedback (`sandbox-escalation`) and deterministic retry-outcome (`exec-retry`)
  truth notes onto logged Jev decisions so online statistical drift monitoring computes real ECE,
  Brier score, and accuracy floors on live traffic without granting Jev extra authority. Expanded
  `packages/engine/eval/tasks/` to 15 deterministic multi-file/security/parsing tasks with unbiased
  `pass@k`, token/cache-hit, USD cost, and A/B comparison scorecards (`--trials`).
- **In-TUI `/login`, authenticated Streamable HTTP `POST /mcp`, RFC 9207 OAuth `iss`, `RuntimeMeter` OTLP export, and runnable Nix flake:**
  Added `/login` (`status|copilot|openai|logout`) in both `goodvibes` and `goodvibes-agent`,
  exposed authenticated Streamable HTTP MCP (`POST /mcp` speaking `2026-07-28` `server/discover` and
  `resources/templates/list`), added tracked `mcp.schema.json`, enforced RFC 9207 `iss` callback
  verification in `oauth-core.ts`, bridged `RuntimeMeter` snapshots into `OtlpMetricsExporter`
  (`v1/metrics`), upgraded `flake.nix` with runnable `bin/goodvibes`, `bin/goodvibes-agent`, and
  `bin/goodvibes-daemon` wrappers, eliminated the last Agent runtime import cycle, and hardened SSH
  `write`/`edit`/`find` realpath guards, startup `ping`, codemode timeout abort + QuickJS handle
  cleanup, virtual-model branch `route_state`, and hosted session tree pruning.
- **DAG session tree (JSONL v3), `/tree`, branch summaries, and durable labels:**
  Added parent-linked `SessionTree` (`platform/sessions/session-tree.ts`), lossless v2 migration,
  `platform/core/branch-summary.ts`, branch-scoped state, and `/tree` (`show|goto|label|labels`) in both
  `goodvibes` and `goodvibes-agent`, persisting the tree on every save/fork/rename/clear/crash/handover
  path, appending compaction and model-change entries, and prefilling the composer on `/tree goto`.
- **Cross-provider reasoning and Gemini thought-signature replay:**
  Added canonical `ReasoningBlock` capture and replay across Anthropic (`thinking` and
  `redacted_thinking` with prompt-cache BP2 safety), OpenAI Responses (`reasoning` +
  `encrypted_content`), and Gemini (`part.thought` + persisted `thoughtSignature`).
- **TypeScript `codemode` sandbox tool and lean `codemode-first` tool profile:**
  Added `platform/tools/codemode/` combining `Bun.Transpiler` with QuickJS-WASM
  (`quickjs-emscripten-core`), 256 MB memory ceiling, leak-free timeout/abort interrupts, zero host
  ambient globals, permission-gated `tools.<name>()`, parallel `Promise.all`, branch `store()`/`load()`,
  BM25 `searchTools()`, Jev `models.classify()` (`codemodeClassify`), `models.generateImages()`, and
  `tools.profile: 'codemode-first'` collapsing secondary tools behind `codemode` and `tool_schema`.
- **Programmable virtual models and owner-configured subagent model pools:**
  Added `VirtualModelProvider`, `ProviderRegistry.registerVirtualModel`, and `agents.modelPool`
  routing injecting live ZeroEval benchmarks, pricing, and effort selection across `AgentManager`,
  `RoutePlanner`, the orchestrator prompt, and contracts.
- **Hardened hooks, QuickJS-isolated limited plugins, scoped `PluginAPI`, git plugin install, and `/reload`:**
  Wired `hookDispatcher` into plugin loading across TUI, Agent, and Daemon (mirroring daemon plugin
  hooks into per-project/hosted-session dispatchers and wiring `registerBootstrapHookBridge` in the
  daemon); dispatched
  `Pre:input:submit`, fail-closed `Pre:shell:run`, `Pre:branch:navigate`, and `Pre:compact:manual`
  (`/compact [focus note]`) live; moved `Pre:llm:chat` after `resolvedSystemPrompt`; aligned
  `Post:tool:*` synchronous transforms with untrusted-content tainting; isolated `limited`-tier
  plugins inside QuickJS-WASM (`plugins/sandbox-worker.ts`); wired concrete `PluginUIHost` and
  `/reload`; and added `plugin install git:<url>[@ref] [-y|--yes]` with SHA-256 confirmation and
  version/commit update changelogs.
- **Split-turn compaction and cumulative file tracking:**
  Added `platform/core/compaction-split.ts` preserving `keptTailMessages` verbatim after compacted
  summaries and setting `noCacheWrite` on compaction summary requests.
- **TUI/Agent parity, inline/accessible mode, IME `Focusable`, Mermaid diagrams, and `OSC 7577`:**
  Wired local `Enter` steer (including buffered `!cmd` context and remote hosted steering) vs
  `Alt+Enter` follow-up, `!!cmd` no-context shell passthrough, `.agents/skills` discovery,
  `/skill:<name>` & `/<template-name>` autocomplete and expansion, custom user theme JSON hot-reload
  with watcher, Kitty/iTerm2 inline images, native pure-TS terminal Mermaid diagram rendering
  (`flowchart`, `sequenceDiagram`, `stateDiagram`, `pie` with OSC 8 links), `OSC 7577` terminal
  session-resume tokens, standalone HTML transcript export, secret-scrubbed `/bug` diagnostic zip
  bundles, `--inline` / `--accessible` main-screen rendering (`InlineViewportRenderer`), live
  composer hardware IME cursor placement, and blocked OSC escape sanitization.
- **WebUI branch comparison with LCS diff, exact review totals, ownership badges, persisted compaction receipts, and guided LAN HTTPS:**
  Added `BranchCompareDrawer` (reachable from every edited/regenerated message via `BranchSwitcher`
  with a bounded LCS line diff), exact `total`/`nextOffset` pagination on `memory.review-queue` and
  `knowledge.candidates.list`, `owners` on hosted sessions, persisted compaction receipts, and guided
  HTTPS checklists on `webui enable --lan` and `pair`.
- **ToS-clean subscriptions, prompt cache optimization, zero-install SSH shim, Seatbelt hardening, vector fallback, drift monitor, MCP `2026-07-28`, and OTLP `v1/metrics`:**
  Wired GitHub Copilot device-code OAuth (`github.com` and GHE) with always-on prompt caching and
  thinking-level cache preservation across Anthropic/OpenAI/Copilot, opt-in budget-capped idle prompt
  cache warming (`provider.promptCacheWarming.*`), OpenRouter `/models/user` key-scoped discovery
  with 24h offline cache, 5 plan-key providers (`opencode-go`, `kimi-code`, `zai-coding`,
  `qwen-token-plan`, `xiaomi-token-plan`), zero-install `--ssh <target>` tool shim and `remote
  discover` (`~/.ssh/config` + Tailscale), default-deny `$HOME` + private `TMPDIR` macOS Seatbelt
  containment, Classic-mode `sandbox.egressAllowlist` support, pure-TS cosine similarity fallback
  when native `sqlite-vec` is unsupported on macOS, periodic deduplicated online Jev statistical
  drift monitoring (ECE, Brier score, rolling accuracy against registered battery floors, and
  model-alias shifts via `startStatisticalDriftMonitor` with restart-persistent alert fingerprints,
  `goodvibes doctor`, and `observe:report`), MCP `2026-07-28` negotiation plus workspace `prompts/*`
  and read-only `resources/*`, async `GOODVIBES_SELF_UPDATE_COMMAND` across `/update apply`,
  launch-time auto-update, and the daemon auto-updater, OTLP/HTTP JSON `v1/metrics` export wired to
  `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` / `OTEL_EXPORTER_OTLP_ENDPOINT`, `flake.nix`,
  `docs/llms-tiny.txt` (~840 estimated tokens), `setup.status`, `trustedDependencies` lifecycle
  auditing, and A/B eval variants.

### Changed

- **Modular decomposition of 14 platform monoliths:**
  Decomposed `config/manager.ts`, `permissions/manager.ts`, `companion/companion-chat-manager.ts`,
  `knowledge/store.ts`, `daemon/control-plane.ts`, `pairing/pairing-token-store.ts`,
  `contract/runner.ts`, `daemon/facade.ts`, `providers/registry.ts`, `mcp/registry.ts`,
  `core/orchestrator.ts`, `control-plane/session-broker.ts`, `tools/registry.ts`, and
  `hosted-sessions/manager.ts` into cohesive, strictly acyclic sibling modules while preserving all
  public exports and behavior.

## [3.7.0] - 2026-12-01

The full write-up is in
[docs/releases/3.7.0.md](https://github.com/mgd34msu/goodvibes/blob/v3.7.0/docs/releases/3.7.0.md).

### Added

- **Daemon-owned exact + semantic web search cache, failover, and LAN cluster peer sharing:**
  Added `WebSearchCache` (`platform/web-search/cache.ts`, registered with `CacheRegistry` as
  `web-search-cache`), tiered TTLs (1 h general, 30 m `week` exact-only, 10 m `day` exact-only,
  6 h public evidence fetches, `fresh: true` bypass), optional neural cosine-similarity matching
  strictly scoped to `embeddingSpace`, automatic provider failover via `webSearch.fallbackProviders`,
  signed LAN cluster pull-through sharing via `WebSearchClusterCacheTenant`, and TUI/Agent
  delegation to the adopted daemon's `web_search.query` endpoint. Every cached or peer-shared hit
  still records into `getProcessUntrustedContentLedger()`.
- **Pre-compaction snapshot persistence and rollback:**
  Added bounded atomic pre-compaction snapshot capture (`platform/core/compaction-snapshots.ts`)
  and `SESSION_COMPACTION_RESTORE` (`/session compaction-restore <#|latest|snapshot-id>`).
- **Compact LLMs docs and offline `goodvibes docs` CLI:**
  Generated `docs/llms-compact.txt` (~10.5k tokens) and `docs/llms-index.json` (165 headings) and
  added `goodvibes docs [topic] [--list] [--limit-tokens N] [--offset BYTES] [--json]`.
- **Command Palette v2 usage ordering and pinning:**
  Added `Pinned` and recency-weighted `Recent` groups, `Ctrl+F` pin/unpin persistence, and v1
  usage file backwards compatibility.
- **Payment veto "Hold for approval":**
  Added `'hold'` (`Hold for approval`, key `h`) on veto asks to pause the countdown and switch to
  an explicit-approval window where silence denies, preserving `APPROVAL_GATE` and `VETO_WINDOW`
  silence invariants.

### Changed & Fixed

- Marked internal nested-dispatch helpers `agent_autonomy_schedule`, `agent_reminder_schedule`,
  `agent_schedule_edit`, and `import_goodvibes_settings` as `nestedOnly: true`.
- Added severity coloring and `! ` prefix for warning/critical status-line notices, auto-dismissed
  stale daemon-offline notices on reconnect, and hid the duplicate approval throbber row when the
  permission modal is open.
- Added `AIHubMix` and human provider labels to `ProviderRuntimeSnapshot` / `ModelWorkspaceModal`,
  fixed urgent Work card selection highlight & duplicated prose, improved mobile banner spacing and
  project chooser visibility, added 1-click inline Library recall toggles, and cleaned up WebUI
  known-limitations docs.

## [3.6.18] - 2026-11-30

The full write-up is in
[docs/releases/3.6.18.md](https://github.com/mgd34msu/goodvibes/blob/v3.6.18/docs/releases/3.6.18.md).

### Fixed

- **Keep multi-unit contract checks, passage locators, groups, and deliverables inside normal context:**
  `fitNormalContextEvidence` (`platform/contract/evidence.ts`) measures the actual
  projected model-facing state (unwrapping `completionReport.finalAnswer`), collapses
  unrelated passed-sibling bloat and oversized read-only `currentFiles` tables,
  distills verbose inspection dumps and superseded failed `tool:find` exploration
  typos into zero-truncation summary ledgers before water-filling cited
  `sourceReads.returnedContent` via `excerptCitedLines`, and deduplicates
  `completionReport.finalAnswer` in `judgeState`/`qualityState`.
  `projectCheckEvidence` (`platform/contract/check-evidence-projection.ts`) keeps
  cited `sourceReads` as plain objects with full readable paths and groups
  metadata-only reads into `additionalVerifiedReadsByDirectory` on `> 80`-read
  units. `locateGoalIssue`/`locateUnsupportedClaim` (`platform/contract/check.ts`)
  omit duplicate `output` when `state + candidates > 27k` tokens, and
  `completion.ts` deduplicates JSON-wrapped synthesis answers and bounds group and
  peer-answer budgets.
- **Carry host-recorded evidence into native settlement verification for read-only contracts:**
  `native-execution-verifier.ts` now supplies host-recorded passed-unit
  `orchestration` (multi-unit contracts) or access-filtered `sourceReads` and
  compacted `commands` (single-unit contracts) instead of judging read-only
  deliverables against an empty evidence bundle, and does not let non-decisive
  (`outcome !== 'act'`) `unsupported_claims` caused by 32k peer-answer truncation
  override an already-verified full-evidence `final-answer-review` pass.
- **Fix internal orchestration confidence, read-only review integration units, and fresh-worker stall reset:**
  Added `stakes: 'low'` (`INTERNAL_ORCHESTRATION_CONFIDENCE`) for internal
  reversible contract/work-ledger orchestration while keeping tool/intake gates
  strictly `'high'`; treated `integration` units on `project_review` contracts as
  read-only in `unitMustWrite` and `unitToolContract`; and reset `detectStall`
  non-progress streaks across prior `stall` checks so fresh replacement workers
  receive their own nudges.

## [3.6.17] - 2026-11-29

The full write-up is in
[docs/releases/3.6.17.md](https://github.com/mgd34msu/goodvibes/blob/v3.6.17/docs/releases/3.6.17.md).

### Fixed

- **Admit owner-surface `work.delegate` directly without daemon-gate refusal:**
  Removed the `conversation === undefined &&` carve-out from `hisOwnPress` in
  `control-plane/routes/capabilities.ts` so `work.delegate` calls from the
  user's own surfaces (`TUI`, `goodvibes-agent`, Web UI, paired devices) are not
  mislabeled as outside callers or refused by Jev on side-effect-free job
  dispatch, while execution inside the delegated job remains gated.

## [3.6.16] - 2026-11-29

The full write-up is in
[docs/releases/3.6.16.md](https://github.com/mgd34msu/goodvibes/blob/v3.6.16/docs/releases/3.6.16.md).

### Fixed

- **Keep daemon lifecycle receipts off the splash screen and main transcript:**
  Removed `'[Daemon]'` from `START_LINE_PREFIXES` (`terminal-shell/first-run/splash-state.ts`),
  gated `noteSplashStartLine` on conversation-routed lines, added
  `TerminalSystemMessageRouter.panel(message)` (`terminal-shell/system-message-router.ts`),
  and routed passive daemon receipts (such as crash-restart notices) to the
  notifications panel / activity feed in both TUI and Agent while keeping
  actionable compatibility warnings high-priority.

## [3.6.15] - 2026-11-28

The full write-up is in
[docs/releases/3.6.15.md](https://github.com/mgd34msu/goodvibes/blob/v3.6.15/docs/releases/3.6.15.md).

### Fixed

- **Preserve `find` inventories, subdirectory structure, and normal-context budgets in check evidence:**
  `compactFindJson` and `summarizeStringPaths` (`platform/contract/evidence.ts`)
  now strip worktree prefixes and noisy `warnings`, summarize `with_stats` file
  object arrays, preserve shared-prefix relative subdirectories and `rootFiles`,
  and count `*.test.*`/`*.spec.*` files accurately. `fitNormalContextEvidence`
  keeps check states inside a `70_000`-char normal-context budget (compacting
  peer integration inspection dumps and oversized `sourceReads` before
  file-inventory receipts), and `commandView`
  (`platform/contract/final-answer-evidence.ts`) indexes successful `tool:*`
  inspection receipts in final-answer review.
- **Resolve unlocalized non-decisive `unsupported_claims` when no passage fits:**
  `locateUnsupportedClaim` (`platform/contract/check.ts`) and
  `native-execution-verifier.ts` now treat non-decisive `unsupported_claims`
  checks as resolved when every candidate passage's independent `fits` reading
  is `<= 0.5`, while still nudging (with the highest-fitting passage) whenever
  any passage has `fits > 0.5`.
- **Supply `latestCheck` and reason on native stall-recovery decisions:**
  `freshUnit` and `targetFailed` (`platform/contract/correction.ts`) now pass
  the latest check summary into their `readDecision` states.

## [3.6.14] - 2026-11-28

The full write-up is in
[docs/releases/3.6.14.md](https://github.com/mgd34msu/goodvibes/blob/v3.6.14/docs/releases/3.6.14.md).

### Fixed

- **Deliver localized candidate passages on unit check nudges:**
  `locateGoalIssue` and `locateUnsupportedClaim` (`platform/contract/check.ts`)
  now look up `selected.pick.choice` instead of `selected.chosen` (matching
  `completion.ts` and `response-completion-findings.ts`), so uncertain
  localizations (`outcome !== 'act'`) are actually included in worker nudges
  rather than silently dropped.
- **Clarify `unsupported_claims` nudge guidance for source citations:**
  `QUALITY_PROBLEM_SENTENCES.unsupported_claims` (`platform/contract/nudge.ts`)
  now explicitly names source `file:line` citations and directs workers to
  either inspect cited lines with `read` or trim uninspected citations.

## [3.6.13] - 2026-11-28

The full write-up is in
[docs/releases/3.6.13.md](https://github.com/mgd34msu/goodvibes/blob/v3.6.13/docs/releases/3.6.13.md).

### Fixed

- **Resolve unlocalized non-decisive `unsupported_claims` readings without stall loops:**
  When every criterion, goal, gate, and other quality item passes,
  `unsupported_claims` is below `act`, and `locateUnsupportedClaim` explicitly
  selects `none` across the report, `runUnitCheck` (`platform/contract/check.ts`)
  now passes with the recorded finding decision in `decisionIds` (verified by
  `native-execution-verifier.ts`), while decisive or localized unsupported
  claims continue to nudge.
- **Include test/directory/extension breakdowns in compact `find` summaries and clarify fresh-worker recovery:**
  `evidence.ts` adds `testFileCount`, `byDirectory`, and `byExtension` to
  compact `find` inventory receipts, and `native-decisions.ts` explicitly
  authorizes launching a routed fresh worker within budget.

## [3.6.12] - 2026-11-28

The full write-up is in
[docs/releases/3.6.12.md](https://github.com/mgd34msu/goodvibes/blob/v3.6.12/docs/releases/3.6.12.md).

### Fixed

- **Prevent autonomous refusal readings from falsely tripping `unavailable` mode:**
  `decideAutonomous` (`platform/gate/autonomous-decision.ts`) now fails closed
  cleanly with `outcome: 'reject'` when `act` was ruled out and no continuation
  exists, instead of throwing `JudgmentError('invalid-response')` and causing
  `decisionOrClassic` to disable the decision model for the remainder of the
  operation.
- **Keep contract check evidence within Jev's 32k normal-context window:**
  `evidence.ts` now compacts large `find` inventories with exact total,
  dotfile, and extensionless counts (3 KB receipt cap), samples head+tail for
  wide whole-file range citations (`> 120` lines), and fits oversized
  `judgeState`/`qualityState` payloads under ~72 KB (~24k tokens) so checks
  stay in fast, accurate normal-context mode instead of tipping into 190k-token
  long-context mode.

## [3.6.11] - 2026-11-28

The full write-up is in
[docs/releases/3.6.11.md](https://github.com/mgd34msu/goodvibes/blob/v3.6.11/docs/releases/3.6.11.md).

### Fixed

- **Complete read-only inspection and citation evidence for contract checks:**
  `sourceReadsFromFolded` (`platform/contract/evidence.ts`) now retains lines
  cited via unique package-relative suffixes, comma-separated multi-ranges, and
  same-line follow-on references; `commandsFromTurns` captures structural
  `read` extracts (`outline`/`symbols`/`ast`) and partial-read `lineCount`
  metadata with a 64 KB inspection cap; `judgeEvidence`/`qualityState`
  partition read-only `tool:*` receipts into `inspections` separate from shell
  `commands`; and `unit-quality` (`unsupported_claims`) explicitly recognizes
  `inspections` and static present-tense code-review observations.
- **Bound `responseFinding.select` candidate fan-out across all call sites:**
  `boundedPassageCandidates` caps localization candidates to 12 balanced
  sentence-aligned passages in `contract/check.ts`, `contract/completion.ts`,
  and `core/response-completion-findings.ts`, preventing 100+ call bursts that
  exhausted `contract.judgmentCallBudget`.
- **Align native settlement verifier with `criterionVerdict`/`qualityVerdict`:**
  `native-execution-verifier.ts` now validates genuine passing decision-log
  readings (`probability <= 0.5`) with exact probability/verdict/outcome match
  instead of rejecting genuine passes whose confidence outcome was `confirm` or
  `escalate`, and `completion.ts` aligns `original-obligation-coverage` with
  `criterionVerdict`.

## [3.6.10] - 2026-11-28

The full write-up is in
[docs/releases/3.6.10.md](https://github.com/mgd34msu/goodvibes/blob/v3.6.10/docs/releases/3.6.10.md).

### Fixed

- **Capture read-only inspection tool receipts in contract evidence:**
  `commandsFromTurns` and `commandReceiptsFromTurns` in
  `platform/contract/evidence.ts` now retain bounded receipts for `find`,
  `analyze`, `repo_map`, `inspect`, `symbols`, and `outline` calls alongside
  `exec`, and `sourceReadsFromFolded` retains content for `(lines N-M)` and
  path-cited compact reads (`<= 160` lines), eliminating false
  `unsupported_claims` nudges when review agents report discovery results.
- **Prevent double-cancel races from cancelling contracts on fresh-worker requeue:**
  `unit-failures.ts` now uses `expectedCancels.has(agentId)` instead of
  one-shot `delete(agentId)` (and `requeueUnit` / `stopForFix` also record
  `runtime.hold?.agentId` and `runtime.settlement?.agentId`), so duplicate
  cancel notifications for a superseded worker never cancel the contract.

## [3.6.9] - 2026-11-28

The full write-up is in
[docs/releases/3.6.9.md](https://github.com/mgd34msu/goodvibes/blob/v3.6.9/docs/releases/3.6.9.md).

### Fixed

- **Fix planner `role-mismatch` deadlock on multi-unit review/research contracts:**
  `roleAgrees` in `platform/contract/plan-checks.ts` now accepts structurally
  required `integration` units regardless of whether `contract.unit-shape`
  classifies their synthesis brief as `implement`, `review`, `research`, or
  `design`, preventing deadlocks against `plan-schema`'s mandatory
  `role: "integration"` requirement for integration groups.

## [3.6.8] - 2026-11-28

The full write-up is in
[docs/releases/3.6.8.md](https://github.com/mgd34msu/goodvibes/blob/v3.6.8/docs/releases/3.6.8.md).

### Fixed

- **Prevent fresh-worker requeue self-cancellation:** `requeueUnit` and
  `stopForFix` now unconditionally add both `unit.activeAgentId` and the
  orchestration item's `agentId` to `runtime.expectedCancels` before cancelling
  or releasing a held worker, preventing fresh-agent swaps from being treated
  as manual cancellations of the entire contract.
- **Bound exhaustive per-file review inventory to feasible repo sizes:**
  `shapeContract` now enables the exhaustive per-file `reviewInventory` gate
  only for repositories up to `EXHAUSTIVE_REVIEW_INVENTORY_LIMIT` (80 files);
  larger repositories use `defaultRepositoryMap` and subsystem-scoped review
  units instead of forcing every sub-agent to read hundreds of files
  individually until correction budgets exhaust.
- **Recognize returned `sourceReads` in `unit-quality` (`unsupported_claims`):**
  Updated `contract.unit-quality` criteria so read-only research/review units
  backed by returned `sourceReads` are not falsely flagged as unsupported
  claims for having empty `commands`/`diff`.

## [3.6.7] - 2026-11-28

The full write-up is in
[docs/releases/3.6.7.md](https://github.com/mgd34msu/goodvibes/blob/v3.6.7/docs/releases/3.6.7.md).

### Fixed

- **Prevent false decision-model rejections on valid native contract operations:**
  Updated `INSTRUCTIONS` in `platform/contract/native-decisions.ts` to state
  clearly that owner authority, workspace scope, immutable root criteria,
  budgets, and structural/unit checks (when `evidence.problems` is empty or
  absent) are host-verified, eliminating false high-stakes escalations into
  plan/fix-plan/correction rejections while keeping harmful/off-task rejection
  strict.

## [3.6.6] - 2026-11-28

The full write-up is in
[docs/releases/3.6.6.md](https://github.com/mgd34msu/goodvibes/blob/v3.6.6/docs/releases/3.6.6.md).

### Fixed

- **Prevent planner deadlock on immutable native root criteria:** Gated
  `readCriterionShapes` (`criterion-shape`) on `checkRootMeaning` alongside
  `checkTrace` and `checkCoverage` in `platform/contract/plan-checks.ts`.
  Immutable `nativeSource` / fixed `originalSource` root criteria cannot be
  restated by the planner, so rejecting them as `not-checkable` deadlocked
  every repair attempt against `checkNativeSourcePlan` until Work failed.
  Unit-level derived criteria and root coverage continue to be checked by
  `unit-shape`.

## [3.6.5] - 2026-11-28

The full write-up is in
[docs/releases/3.6.5.md](https://github.com/mgd34msu/goodvibes/blob/v3.6.5/docs/releases/3.6.5.md).

### Fixed

- **Prevent false `NATIVE_EXECUTION_REFUSED` on authorized daemon Work starts:**
  Clarified `work-ledger.native-start` instructions in
  `workflow/work-ledger/native-execution.ts` so the decision model recognizes
  host-verified authority, workspace scope, and active work claim (`existingActiveClaim: true`) and admits ordinary authorized work with high confidence while still rejecting harmful requests.

## [3.6.4] - 2026-11-28

The full write-up is in
[docs/releases/3.6.4.md](https://github.com/mgd34msu/goodvibes/blob/v3.6.4/docs/releases/3.6.4.md).

### Fixed

- **Service-managed daemon login-shell environment hydration:** When
  `goodvibes-daemon` starts under `systemd` or `launchd`, it now hydrates
  missing variables from the user's login shell into process memory (never
  overwriting service-unit variables or writing secrets to disk), so
  environment variables exported in `~/.bashrc`, `~/.zshrc`, or `config.fish`
  (`TYPESAFE_API_KEY`, provider API keys, tool tokens, `PATH`) work directly in
  the daemon without copying them into `secrets.enc`.
- **Unified decision-model readiness across all callers:** `composeJudgment`
  now registers a process-level stored-key probe consulted by `decisionModelSet`
  (and forwarded through `decisionModelReady`, `permissionDecisionModelReady`,
  `cliDecisionModelFacts`, `decisionModelChoices`, and judgment fallbacks), so
  the permission gate, `status`/`doctor`, and Settings UI stay consistent.
- **Live Work step progress at the daemon source:** Both `work.list` (`runOf`)
  and `summarizeContract` now derive live step progress in `statusLine` while a
  contract is running without an explicit pause/terminal line, bringing live
  step visibility to WebUI, Work board, CLI, `goodvibes-agent`, and TUI alike.
- **Normalized remaining terminal redraw timers:** Updated spinner intervals in
  `orchestrator.ts`, `hosted-turn-activity.ts`, and `first-run-flow.ts` to
  250 ms (4 Hz) to match `ActivityAnimation`.

## [3.6.3] - 2026-11-28

The full write-up is in
[docs/releases/3.6.3.md](https://github.com/mgd34msu/goodvibes/blob/v3.6.3/docs/releases/3.6.3.md).

### Fixed

- **Live step progress for daemon-delegated work:** `daemon-work-delegation`
  now uses a concise single-line title and reports live step transitions from
  `run.steps` (planning, `N/M steps done · running: ...`, checking, and `needs
  you in Work (Ctrl+G then w)`) instead of freezing on a static `"running on
  the daemon"` line while agents execute.
- **Decision model secret-store fallback under service managers:**
  `composeJudgment` and `decisionModelSet` now recognize and load a stored
  `TYPESAFE_API_KEY` (or configured `judgment.keyName`) from the daemon secret
  store when the default `env` key is absent under `systemd` / `launchd`,
  preventing finished daemon work from pausing in `needs-you` when the decision
  model key is stored in the daemon vault.
- **Lower idle waiting CPU in the terminal app:** Reduced `ActivityAnimation`
  spinner redraw cadence from 80 ms (12.5 Hz) to 250 ms (4 Hz, and 1 s under
  `display.reduceMotion`), cutting terminal redraw CPU overhead while waiting
  on daemon work.

## [3.6.2] - 2026-11-27

The full write-up is in
[docs/releases/3.6.2.md](https://github.com/mgd34msu/goodvibes/blob/v3.6.2/docs/releases/3.6.2.md).

### Fixed

- **OAuth subscription token-revision crash recovery:** `SubscriptionManager`
  now recovers newer persisted token revisions from the secret store when
  `shared/subscriptions.json` lagged behind after a daemon restart or crash
  mid-refresh (and advances `tokenRevision` on the next refresh claim),
  preventing live OAuth subscriptions such as OpenAI's from appearing signed
  out with `"No model is set up yet."`.

## [3.6.1] - 2026-11-27

The full write-up is in
[docs/releases/3.6.1.md](https://github.com/mgd34msu/goodvibes/blob/v3.6.1/docs/releases/3.6.1.md).

### Fixed

- **Managed daemon restart after suite updates:** Terminal app and Agent suite
  updates (`applyUpdate` / launch auto-update) now restart the running managed
  `goodvibes-daemon` service when `goodvibes-daemon` is replaced on disk,
  preventing an immediate version-skew mismatch against the outgoing daemon
  process.
- **Incompatible daemon handling & auto-reprobe in the terminal app:** Wired
  process-wide daemon refusal across `operator-endpoint` and
  `connected-host-client` when the daemon on the configured port is an
  incompatible version, raised both terminal build floors to `3.6.0`, surfaced
  the mismatch and restart command cleanly on delegated work (instead of
  `Unknown gateway method` or `auth_required`), deduplicated repeated poster
  errors, and armed automatic reprobe so restarting `goodvibes-daemon` heals
  the running terminal session.
- **OpenAI subscription live model discovery:** Added the required
  `client_version` query parameter (using the platform SemVer version) and
  `OpenAI-Beta` header to `GET /backend-api/codex/models`, fixing `400 Bad
  Request` failures on `openai@subscription` discovery.
- **Voice wake capture buffering & drop-report throttle:** Added 80 ms capture
  latency flags (`--latency-msec=80` for `parecord`, `--latency 80ms` for
  `pw-record`) so microphone audio arrives frame-by-frame instead of 2-second
  bursts that overflowed the wake queue, increased queue headroom, and fixed
  `WakeListener` so drop summaries honor the 30-second report interval across
  bursts.

## [3.6.0] - 2026-11-27

The full write-up is in
[docs/releases/3.6.0.md](https://github.com/mgd34msu/goodvibes/blob/v3.6.0/docs/releases/3.6.0.md).

### Upgrading from 3.5.0

- Run the terminal app, Agent, daemon, and web UI on 3.6.0 together; the
  installer and updater replace every program as one suite.
- Daemon records live under `<daemon home>/records/.goodvibes/` regardless of
  launch directory; existing 3.5.0 records are carried forward automatically on
  first start.
- Rolling back to 3.5.0 keeps sessions, settings, memory, schedules, paired
  devices, providers, and remembered permission rules intact.

### Added

- All 14 function groups rendered as shared Places across the terminal app,
  Agent, and web UI, with `find` / `do` CLI discovery and execution across all
  three programs.
- `<ResultPane>` support in the web UI command palette runner so long
  capability outputs display whole instead of truncating in a toast.
- Tailscale Serve controls in Devices and network in both terminal programs;
  one-click quick action in the web UI mode chip when decision models are
  switched off.
- Multi-project `workingDirectory` / `x-goodvibes-project` routing for
  checkpoints, rewind, skills, hooks traces, triggers, CI watches, worktrees,
  and session/task creation.

### Changed

- Simplified single-user authority: every credential of your install acts as
  you immediately across projects and shared resources (bounded only by stored
  scopes); retired `programs.sock` registration checks and dead per-device
  project/shared-kind grant controls.
- Kept chat slash commands focused on the 20 core commands while exposing full
  Places and capability search through the UI and `Ctrl+K` palette.
- Deduplicated Power and Tailscale settings panels in the web UI; updated
  judgment model validation to allow `@` and up to 256 characters; removed
  Unix-only leading-slash project path checks.
- Compacted generated `operator-contract.ts` emission to eliminate multi-GB
  TypeScript compiler heap usage, and replaced fragile prose/table/snapshot
  checks with real contract and behavior tests.
- Replaced hardcoded built-in provider `defaultModel` literals with
  programmatic default resolution backed by `models.dev` benchmark rankings
  (and live-discovered model lists), refreshing automatically whenever the
  `models.dev` catalog or provider listings update.

### Fixed

- Daemon startup single-flighting, boot-recovery task drain on shutdown,
  complete startup-failure rollback, and generation/epoch fencing for HTTP and
  LAN HTTPS listeners.
- Project eviction TOCTOU in CI watch repair, git lock wait recovery for `-C` /
  `--git-dir` and `SIGKILL`'d holders, bounded caches/standing maps, and
  idempotent telemetry/channel-health/checkpoint teardown.
- Atomic writes and honest partial-failure reporting across config reset,
  settings sync, preset loading, secret deletion, carry-forward markers,
  channel setup/logout, support diagnostics, and installer/uninstaller scripts.
- Array-valued `listOperatorInput` filters in terminal/web list queries,
  Agent auth-path resolution (`DAEMON_STATE_SURFACE_ROOT`), Agent `work.brief`
  visibility, and safety badge counts distinguishing policy issues from device
  tokens.

## [3.5.0] - 2026-11-24

The full write-up is in
[docs/releases/3.5.0.md](https://github.com/mgd34msu/goodvibes/blob/v3.5.0/docs/releases/3.5.0.md).

### Upgrading from 3.4.8

- The daemon's pairing answers changed shape; run every program on 3.5.0.
- Session switching in the terminal programs is `Alt+N` / `Alt+P` (not `Tab` /
  `Shift+Tab`); the web app's New chat is `G N` and Toggle theme `G T`.
- Going back to 3.4.8 keeps sessions, settings, memory, schedules, paired
  devices, providers and remembered rules; folders trusted for having nothing
  of their own to run, skipped setup topics and price-change answers wait
  unused until the next upgrade.

### Added

- First run's "Who decides" step (Jev with a TypeSafe key checked once, another
  decision model, or Ask me), asked once: Esc puts it off and the status line's
  mode segment opens it again; a home upgraded from 3.4.8 is shown it once. A
  usable provider key in the environment is used without a question.
- `provider.refreshListsAtStart`; `display.mouseCapture`; second default keys
  for every `Alt` and `Ctrl+Shift` action.
- `run --output stream-json` opens with a session frame; `--prompt-file` and
  `-` (standard input) for the prompt; `secrets set <KEY>` asks hidden.
- Opt-in https on the local network (`webui enable --lan --https`,
  `controlPlane.lanHttps.*`).
- Provider sign-in and API keys from the web app; files on native requests.
- `update.status` `installing` carries `fileReceivedBytes`, `fileTotalBytes`,
  `fileNumber` and `fileCount`; `SuiteUpdateOptions.onFiles`;
  `DaemonAutoUpdaterOptions.releasesUrlNow`; `FirstRunDeps.whoDecidesAsked` and
  `recordWhoDecides`, `openWhoDecides`, `openModeSegment`,
  `CommandContext.openWhoDecides`;
  `UpdateRequestOptions.onReceived` is told a file's size; `EmailConnectionTestResult`
  carries `failure` and `server`; `docs/llms.txt`.

### Changed

- A malformed tool call, and a write refused in a restricted folder, go back to
  the model as the call's result; the turn goes on.
- The model is told its environment (folder, system, date, repository), and
  Jev's reason when Jev refuses.
- A folder with no hooks or tool servers of its own is trusted without a
  question; one that has them is asked about as the program opens.
- A typed command or a submitted form runs at once; asks that weaken a
  protection open on No and say how long they last; the approval card's reason
  key is `w`, and numbered choices answer to their numbers.
- Lists and screens re-read by themselves on change events, on opening and on
  reconnect; `update.releasesUrl` is read before every check.
- `/model` opens the full picker; `/update daemon` shows one progress line
  updated in place; the installer's PATH advice is one notice; the Work view
  offers stop only once a work was started; Google setup's mail check names
  the cause it saw.
- A plugin whose switch-on its tier refused stays switched on, so setting the
  tier starts it, also after a restart.

### Fixed

- `goodvibes acp` answers prompts and reports a failed run as a failure.
- A custom provider's key typed at the key prompt is used.
- Uploads after `~/.goodvibes` went private; `/mcp accept-tools` reading the old
  tool list; the compaction preview's estimate; checkpoint notices reaching web
  clients; the relay announcing every reconnect; a machine-group join reported
  as a lost connection.

## [3.4.8] - 2026-11-22

The full write-up is in
[docs/releases/3.4.8.md](https://github.com/mgd34msu/goodvibes/blob/v3.4.8/docs/releases/3.4.8.md).
3.4.7 was tagged but never published; 3.4.8 is 3.4.7 without its change to the
installed web UI folder.

### Upgrading from 3.4.6

- `models.list` answers carry `recommended` on the models of the Recommended
  short list; a 3.4.6 client refuses them, so run every program on 3.4.8.
- The model catalog cache is version 8 (release dates); a version 7 cache is
  used at once and read again in full in the background.

### Fixed

- The standalone daemon loads the model catalog at start and checks it when it
  is due; its model lists said "kind unknown" for every model.
- `config.setMany` answers carrying `effectiveOrigin` no longer fail the
  client's answer check.
- Channel replies, status lines and work labels cut to fit say they were
  shortened instead of ending in a bare ellipsis.

### Changed

- The web model menu is placed beside its control within the window, opens
  centred over a dimmed page when neither side has room, and its footer says
  one thing for the current pick.
- Every model picker shows up to five Recommended models with why, from the
  catalog's release dates, context windows and prices.
- The approval that makes a rule is "Yes, and remember (choose what)".
- Turning payments on asks "Ask me before every purchase" or "Buy, and give me
  N minutes to stop it".
- The Agent workspace footer says `a-z start a message, Esc there comes back
  here`; Esc on unsent text returns to the area and row left.
- Muted and faint terminal text is at least 4.5:1 in every built-in theme.

## [3.4.6] - 2026-11-22

The full write-up is in
[docs/releases/3.4.6.md](https://github.com/mgd34msu/goodvibes/blob/v3.4.6/docs/releases/3.4.6.md).

### Upgrading from 3.4.5

- `models.list` answers carry `modelList` per provider, `textWork` per model,
  and `pinned` and `recent`; a 3.4.5 client refuses them, so run every program
  on 3.4.6. New method `models.refresh` (`POST /api/models/refresh`).

### Fixed

- On a daemon only its own machine can reach (the default), every pair surface
  gives a sign-in link and code for a browser on that machine again
  (`forThisMachine`), with no QR code, instead of no code at all.
- The web app no longer breaks on a plain-http network address
  (`crypto.randomUUID is not a function`); copy buttons fall back where the
  browser keeps the clipboard from the page.
- Model lists: a changed list is announced to every client; the shared model
  catalog is checked again when it is a day old; the web app re-reads lists on
  that announcement; `/model refresh` reads the daemon's lists too; the model
  picker's `Ctrl+R` runs `/model refresh` (it ran a command that does not exist).

### Changed

- The web composer's model control is one menu: provider, model, effort, with
  a filter across every provider, "Refresh models" and "Make this the default
  for new chats".
- The status bar and the web header chip say `Permissions:` before the mode in
  force (`Permissions: asking you, for now · ...`).

## [3.4.5] - 2026-11-22

The full write-up is in
[docs/releases/3.4.5.md](https://github.com/mgd34msu/goodvibes/blob/v3.4.5/docs/releases/3.4.5.md).

### Upgrading from 3.4.4

- Pairing needs every program on 3.4.5: `pairing.posture.get` and
  `pairing.handoff.create` answers carry `reach`, which a 3.4.4 client refuses.
- A Google connection made with the Agent's `/calendar connect google`
  (`GOODVIBES_CALENDAR_GOOGLE_TOKENS`) is moved once, at the daemon's first
  start, into the one Google connection (`GOODVIBES_GOOGLE_OAUTH_REFRESH_TOKEN`,
  with `GOODVIBES_GOOGLE_OAUTH_ACCOUNT` beside it), with one notice. After a
  rollback to 3.4.4 the daemon keeps it; the Agent's `/calendar` needs
  `/calendar connect google` again.

### Changed

- The status bar, the ask card and the web chip lead with the mode in force,
  then the saved choice and when it takes effect, then a failure;
  `sessions.permissionMode.get` words gain `chosenWhen`, `chosenShort` and
  `failure`. The choice is named "When GoodVibes asks" everywhere.
- Every pairing surface asks the daemon first; `pairing.handoff.create`
  refuses an unreachable code with `409 PAIRING_CODE_UNREACHABLE` unless
  `forThisMachine` is set. `goodvibes pair` exits 1 when no code is made.
- The model picker's tabs are named for their job, list only text models, and
  gain a Decision model tab wired to the `judgment.*` settings.
- The workspace trust prompt, `--help`, the command palette, the remember
  menu, the Agent workspace and the daemon's command failure lines are
  reworded as in the release notes.
- Web app: text contrast, per-chat model picks, Queue and Send now, unknown
  `/commands` held, connected-only starting points, every-word settings
  search, Sign in again on an expired provider, memory ratings and scopes,
  Files in this chat, code wrap, phone message actions and asks banner,
  calendar ranges and names, and a pin that holds where it fits.

## [3.4.4] - 2026-11-22

The full write-up is in
[docs/releases/3.4.4.md](https://github.com/mgd34msu/goodvibes/blob/v3.4.4/docs/releases/3.4.4.md).

### Upgrading from 3.4.3

- History lines saved by 3.4.3 and earlier hold a long paste's placeholder
  only (its text was never saved); they load and are sent as that plain text.
- After a rollback to 3.4.3, lines saved by 3.4.4 show their placeholders and
  the `input-history-pastes` folder is left alone.

### Fixed

- A message brought back from the input history (Up, Down, `Ctrl+R`) comes
  back with its pasted text, in the same run and after a restart, in the
  terminal app and the Agent: each long paste is folded as its shortcut,
  holds its whole text, and is sent in full. Pasted images come back for the
  rest of the run.
- A placeholder recalled after a restart no longer picks up the text of
  another paste with the same number.

### Changed

- Pasted text in the input history is kept in `input-history-pastes/<key>.txt`
  beside the history list, written once when first sent, read only when
  recalled, redacted like typed lines, up to 8 MiB in all (newest first); a
  file is removed when no kept line names it. The list itself stays lines as
  typed, so a send with no new paste writes what it wrote in 3.4.3.

## [3.4.3] - 2026-11-21

The full write-up is in
[docs/releases/3.4.3.md](https://github.com/mgd34msu/goodvibes/blob/v3.4.3/docs/releases/3.4.3.md).

### Upgrading from 3.4.2

- Settings an earlier version left in a program's own settings file are
  carried forward once: daemon keys (such as `service.*`) move to the daemon's
  settings file, keys this release no longer has are taken out, the file as it
  was is kept as `<file>.before-3.4.3`, and one line says what moved.
- The start-up sweep removes the worktrees of contracts that ended and hold
  nothing of their own, and says so once.
- The decision log is carried forward to a smaller form in the background, 500
  rows at a time; a line says how much space came back once it is rewritten.
  3.4.2 after a rollback keeps the new file aside as
  `decisions.sqlite.unrecognized-1` and starts a new log.
- Removed settings: `judgment.decisionDeadlineMs` and keys earlier releases
  had and this one does not read (listed in the release notes).

### Added

- The `agent` tool's `activity` mode: what each contract and agent of the
  session read, changed, ran and reported, across a restart of the app.
- After a crash, a contract that was running is found on disk and reported to
  you and to its session's model.
- `CONTRACT_WAITING`: a contract no model can be routed to plan waits, says
  why once, and plans when a provider serves the work.

### Changed

- When you ask for agents, they start. Plain code reads what you said about
  agents across the conversation; only an unclear case asks the decision model,
  once; when it cannot answer, `yolo` and `just-vibes` start, `ask-me` and
  `jev-decides` ask you once, `Decision Model Only` refuses. A refusal quotes
  your words in full; a refused plan is no longer held.
- A decision model that cannot answer no longer ends a contract: the check is
  decided by code, the unit is recorded as not judged, the work is kept and
  the contract goes on.
- Requests to the decision model are sized to what each target accepts and
  split by question when larger.
- Contract gates run only for what a unit changed; in a worktree the project's
  dependencies are linked in.
- Notices only when something needs you; contract and agent progress shows on
  the work's row, in F2 and in the activity log. No "Not verified" line after
  ordinary answers.
- The decision deadline is removed; a decision ends when the server answers,
  errors or the connection fails. `judgment.timeoutMs` stays, to notice an
  attempt that never gets an answer.
- The decision log stores each question set once and gives space back.
- `find` honours ignore files, has no fixed time limit and returns partial
  results marked as such.

### Fixed

- A provider is no longer held out of routing because its model list could
  not be read.
- Worktrees are released when their contract ends, however it ends.
- A compaction no longer keeps a copy of the whole conversation each time.
- A failed automatic compaction is said once.
- The Agent says why a message runs in its own process once per machine.
- A decision model that gives no usable answer, for any reason (a request too large for it included), no longer ends a turn: every decision takes its fallback and the outage is said once; under `Decision Model Only` the one tool call is refused with the reason.
- A contract resumed after a restart no longer adds a `[Background work]` notice for each planner agent it runs.
- A contract held at start because its input could not be restored is said in one line with why and what to do, and a project folder copied, moved back or restored from a backup no longer holds it.

## [3.4.2] - 2026-11-21

The full write-up is in
[docs/releases/3.4.2.md](https://github.com/mgd34msu/goodvibes/blob/v3.4.2/docs/releases/3.4.2.md).

### Upgrading from 3.4.1

- The update to 3.4.2 is done by the release you are running: a 3.4.1 or
  earlier daemon on a slow connection can still hit its own two-minute limit
  while downloading it. It tries again at its next check, and
  `goodvibes-daemon update --check` asks it to try at once.

### Added

- `goodvibes-daemon update` and `/update daemon` show an update in progress
  and how much of it has arrived; `update.status` and `update.check` carry
  `installing` (`version`, `since`, `receivedBytes`, `file`, or null).

### Changed

- No clock ends an update: the daemon's update, `goodvibes update`, the
  Agent's `/update` and its hourly update run until the release is installed,
  the server or connection fails, the update is cancelled or the program
  stops. A transfer that receives nothing for 300 seconds is still ended.
- An update at start-up is no longer cancelled at `update.applyTimeoutMs`: the
  launch waits that long, then starts the installed version while the download
  carries on in the background and reports when it is done.
  `update deferred: will retry next launch` is gone.
- Release files are written to disk as they arrive and checked in pieces,
  instead of being held in memory whole (updates had peaked at about 2.7 GB).

### Fixed

- The `pending:` line no longer says a release was downloaded and verified
  when it had only been found: `pending: <version> was found ...; it downloads
  and installs when no work is in flight`.
- Update, crash and rollback receipts show the machine's own time zone again
  (3.4.0 and 3.4.1 wrote UTC); `daemon.timezone` still decides when set.

## [3.4.1] - 2026-11-21

The full write-up is in
[docs/releases/3.4.1.md](https://github.com/mgd34msu/goodvibes/blob/v3.4.1/docs/releases/3.4.1.md).

### Upgrading from 3.4.0

- Plugin trust is bound to every file of a plugin. A 3.4.0 tier is carried
  forward when the plugin's folder, manifest and entry file are what was
  trusted, and the first start says so once ("Plugin trust carried forward from
  the earlier version for N plugins (names); ..."); any other plugin needs
  `/plugin trust` again.
- A stored safety setting that does not read as valid no longer refuses the
  settings file: its feature is held at its strictest value and the first start
  says once "Setting <key> could not be read (<file>): it <why>. Fix it with
  /settings or in <file>; until it is fixed, <what is held>." A retailer list
  entry that names no shop, which 3.4.0 accepted, is one such value: every
  purchase asks until it is fixed.
- An unreadable stored `permissions.tools.<tool>` holds that tool at `deny`
  (every call refused) until it is fixed.
- Hooks marked `async` under a deciding point, and chains with an unreadable
  `within` or `debounce`, are no longer loaded; the rest of the file is, and
  each entry left out is named once with its file and reason.
- A custom provider whose name holds `:` or a space is not loaded; the file is
  named once with a suggested name, and every other provider loads.
- An Azure remote backend whose stored credential is not a service principal
  `{"clientId", "tenantId", "certificate"}` stays registered but refuses every
  command; the daemon names the backend and the secret reference once.
- `--yolo` with `--just-vibes` is refused (exit `2`) instead of the later flag
  winning, naming which one to drop; `--yolo --no-worries-just-vibes` is
  accepted.
- Stored knowledge extractions are read again once, and Home Graph snapshot
  nodes rewritten once, at the first start or sync.
- Not kept after a rollback to 3.4.0: plugin trust set by 3.4.1, push device
  removals still waiting to reach the group, a memory class refiled against a
  3.4.0 memory host, the Agent's list of settings-import undo entries.

### Added

- `--key -`, `--passphrase -` and `--token -` for the daemon's `cluster`
  commands, and a piped key for `cluster join`.
- `--replace` for `/services export`, `/security save-sandbox` and `/provider
  export`; `-` clears a detail in `/todo edit`.
- A Share section on a hosted session's Transcript tab in the web UI.
- `partly-delivered` as a schedule run's outcome.
- `remote.peers.list` takes `kind` and `limit`; `memory.records.update` takes
  `cls`; `calendar.events.get` carries `cancelled`; `email.expectation.wait`
  answers `replaced`; hosted-session history rows carry `correlationId`.
- The `./terminal-shell/turn-anchor-recording` subpath.

### Changed

- Show no suggested prompts on the start screen of the terminal app and the
  Agent: the "Try one of these" block under the logo is gone, and Tab in an
  empty composer and a click on a suggestion no longer fill the composer.
  Nothing else on the screen moved.
- Never-run rules, owner-only deletions and new-recipient asks read through
  shell keywords, grouping, comments, shell options, `cd` and the exec call's
  own `cwd`; a script that cannot be read, or a command or script path built at
  run time, counts as unreadable and is refused or asked about.
- Hook decisions rank deny, ask, allow; a later `allow` no longer cancels an
  `ask`. `/hooks enable|disable` refuse a chain.
- Reviews of memory and notes are the owner's (`OWNER_REVIEW_REQUIRED` for the
  model). `/services import` asks first and is the owner's.
- `--at` for a schedule is read in `--tz`, else your zone; free-form dates are
  refused.
- Retailer lists read `www.` hosts and shop URLs as their domain; the full
  public suffix list, private section included, tells shared-hosting sites
  apart.
- One launched browser at a time; `exec` with `until` and no `kill_after`
  leaves the command in the background at the match; `read` refuses a file
  that is not UTF-8 unless `force_text`.
- `goodvibes service install|start|restart` exits `1` when the daemon never
  ran or answered; `goodvibes surfaces enable ntfy` exits `1` when a topic name
  cannot be stored.
- `email.attachment.get` requires `uidValidity`; a confirmed `occasions.remove`
  requires `line`; `remote.peers.list` without `limit` returns every peer.
- `channels.profiles.set` and `delete` that loosen a mode go to the owner
  (`202` `OWNER_APPROVAL_PENDING`, `403` `OWNER_ONLY`).
- `/cloudflare disable` asks first and removes the Worker's credential from the
  Secrets Store, or warns that it could not.
- The release installer prints `restarted` only once the unit's daemon is
  serving; the `PATH` line never fails an install.

### Fixed

- A spoken message is added after the composer draft instead of replacing it.
- A guest on a channel allowlist is no longer treated as the owner; direct
  messages are judged by the direct-message policy on every channel.
- Mail: draft refusals name the cause, a lost draft answer is not saved twice,
  a half-done archive or delete says so, and an attachment is downloaded only
  for the mailbox generation it was listed under.
- A Google calendar create under a deleted event's UID restores the event; a
  CalDAV update keeps the organizer and the attendees it did not name.
- Owed failure, missed-run, refund and settlement notices are sent at the next
  start instead of never.
- While the authority record cannot be read, push, passkey and relay changes
  are refused instead of wiping local state; a removed push device stops being
  served at once.
- A daemon settings file that cannot be read is left in place instead of being
  moved aside.
- Many replies that read as success now say what happened: unread lanes,
  undelivered replies, an unreadable onboarding state, failed record writes.
- Messages that named commands that do not exist (`/subscription login`,
  `/approvals`, `/fleet`, `/work intake-status`, `/settings <where>` and
  others) now name the real ones.

### Removed

- From the `terminal-shell/first-run` subpath: `starterPrompts`,
  `starterPromptsFor`, `readFolderFacts`, `FolderFacts`,
  `takeNextStarterPrompt`, `starterPromptAtRow` and
  `fillComposerWithStarterPrompt`. `installSplashAdditions` no longer takes
  `workingDirectory` or `fillComposer`, and `SplashAdditionsView` no longer
  has `folder` or `prompts`.
- `PERMISSIONS_COMMAND`, `runPermissionsCommand`, `HookPointContract.timeoutMs`,
  `ProfileManager.sanitizeName`, `TaskRetryPolicy` and the runtime task retry
  fields, the synchronous `PairingTokenManager.revoke`,
  `GoogleClientCredentials.authUri`, `bundledMultiLabelSuffixes` and
  `bundledWildcardSuffixParents` (now `bundledPublicSuffixRules()`),
  `DocumentSync.changed`, and the `mcp-tool-available` capability probe.

### For contributors

- The public suffix data carries the private section in its own tables; the
  drift check reports a dropped private rule without failing.

## [3.4.0] - 2026-11-20

The full write-up is in
[docs/releases/3.4.0.md](https://github.com/mgd34msu/goodvibes/blob/v3.4.0/docs/releases/3.4.0.md).

### Upgrading from 3.3.x

- Switch every webhook sender to the listener's own token: the webhook
  listener no longer accepts the operator token. The token is created on the
  first start in `<daemon home>/http-listener-token.json` (or comes from
  `GOODVIBES_HTTP_TOKEN`), said once, and printed by `goodvibes-daemon
  listener token --show`. A sender still on the operator token gets `401`
  `OPERATOR_TOKEN_NOT_ACCEPTED`.
- Update the daemon first: both terminal programs refuse a daemon older than
  3.3.2 (was 3.1.2).
- Set `daemon.connectedHost.url` for an Agent that reached another machine
  through `controlPlane.host` alone; it now refuses before sending anything.
- Fix or remove a corrupt `daemon-settings.json`: the daemon now refuses to
  start with it, naming the file.
- On the first start the daemon moves `power.keepAwake` into its own
  settings, removes `daemon.connectedHost.*` copied there by 3.3.4, clears a
  `web.publicBaseUrl` that held only its own, loopback or placeholder address,
  sends the chat answers closed sessions still owed, and starts agreed work
  left unstarted; each move is said once.
- Removed: the setting `push.subscriptions.sweepIntervalMinutes`; the error
  codes `TOKEN_EXPIRED`, `VALIDATION_FAILED`, `INVALID_INPUT`,
  `INVALID_REQUEST` (all `INVALID_ARGUMENT`), `REQUIRE_CONFIRM` and
  `EXPLICIT_USER_REQUEST_REQUIRED` (both `CONFIRMATION_REQUIRED`),
  `INSTALL_E111`; the method `knowledge.graphql.execute` (now
  `knowledge.graphql.query` and `knowledge.graphql.mutate`); the event
  `COMPANION_MESSAGE_RECEIVED`; the Agent's `/plugin-trust` (now `/plugin`).
- Renamed codes: `step-up-required`, `relay-disabled`, `relay-code-revoked`
  are `STEP_UP_REQUIRED`, `RELAY_DISABLED`, `RELAY_CODE_REVOKED`. A refused
  calendar or mail password is `424` (`CALENDAR_AUTH_FAILED`,
  `EMAIL_CREDENTIALS_REJECTED`), not `401`.
- Exit codes: `start-service` and `restart-service` exit `3` when the service
  is not running afterwards (was `0`); `stop-service` exits `1` when it still
  runs; `uninstall-service` exits `1` when it cannot save the choice; the
  release installer exits `4` when it installed with problems; the terminal
  app exits `143` on SIGTERM and `129` on SIGHUP.

### Added

- `/setup connect-daemon`, to point either program at a daemon on another
  computer; the Agent dials `daemon.connectedHost.url`, https included, and
  `--runtime-url` accepts `https://`.
- `/session resume <id> --force` asks the terminal holding the session, through
  the shared daemon, to save it and let go, then resumes it here.
- `goodvibes-daemon listener token [--show] [--json]`.
- `/devices requests`, `approve <request> [--replace]` and `reject <request>`,
  and Waiting to pair in the web UI, for devices asking to pair as nodes. The
  Agent's `/devices` pairs, shows and unpairs its host and handles the relay;
  the Agent has `/plugin` and `/hooks`.
- `sessions.hosted.unshare`, and Remove beside each owner in the web UI.
- Pair a new device in the web UI's Paired devices.
- `webSearch.defaultProvider` and `defaultProviderId` on
  `web_search.providers.list`.
- `/template save --everywhere`; `Template replaced` when it overwrote one.
- WebSocket event frames carry `id`, and a socket opened with `?lastEventId=`
  is replayed from it.
- `/exit` is accepted in both terminal programs and does what `/quit` does (it
  is not listed).

### Changed

- A session is written by one terminal at a time: a second terminal is refused
  at resume, save or delete with `SESSION_OPEN_ELSEWHERE` and what to do.
- A chat message's sender is answered exactly once, whoever runs the turn;
  `sessions.messages.create` with no `kind` queues a follow-up turn and answers
  `{messageId?, sessionId, inputId, mode}` (no `routedTo`).
- A client asking the daemon to check for an update is answered as soon as a
  release is found and the handover reserved (`check: found <version>; the
  daemon is installing it now and will restart into it`).
- Contract gates, the exec tool and sandbox sessions share one view of the
  home folder: toolchain installs read-only, build caches writable, secrets
  hidden. Contract gates run contained, without credential variables.
- `power.keepAwake` is the daemon's setting; the forwarding from the terminal
  programs is gone.
- A starting daemon is waited on by its ready record, with one line saying it
  is starting; the failure line appears only when the service stopped.
- An approved loosening is applied as part of the approval; a change that
  cannot be applied leaves the ask open (`APPROVED_NOT_APPLIED`). Every
  confirmation refusal is `CONFIRMATION_REQUIRED`, and a method that needs a
  confirmation lists `confirm` as required in its input schema.
- `devices.grants.revoke` declares in its schema that one of `grantId`,
  `nodeId` or `capabilityId` is required.
- `/plugin` and `/update` have one description in both programs: the Agent
  gains `/plugin dirs|inspect|review` and `/update review|save-review|read-review`;
  `/plugin open`, `publish-local` and `unpublish` stay the terminal app's and
  are refused in the Agent with the reason.
- `/devices revoke` of a device another principal paired says it was put to
  the owner as an approval, instead of "was already gone".
- Deletions and sends run through wrappers (`setsid`, `flock`, `busybox`, `env
  -S`, ...) or a script are read as such: owner-only and new-recipient asks.
- A program attached to a daemon on another machine shows that daemon's
  settings and refuses a change while it is down; nothing is written locally.
- Cron schedules created without a zone follow `daemon.timezone`.
- Usage `inputTokens` is fresh input for every provider; cached input is no
  longer counted twice, and every program prices cache tokens the same way.
- `web.publicBaseUrl` is never filled in by the daemon; `--json` failures of
  `goodvibes-daemon` are one JSON document on stdout.
- Relay settings apply without a restart, and a failed relay start reads
  `failed`.

### Fixed

- After a restart accepted by systemd the old daemon exits at once instead of
  using a full processor core until stopped; a supervised daemon also exits
  right after an accepted rollback handover.
- `run --timeout` no longer uses a full processor core while it waits for the
  deadline.
- Saving the same card twice keeps the security code when the repeat carries
  it and the stored card had none.
- A Stop sent before a queued turn starts cancels it
  (`stoppedBeforeStart: true`) instead of `NO_ACTIVE_TURN` followed by the turn
  running.
- A send or a write whose answer was lost is not repeated: channel replies,
  notifications, Google Calendar creates, `/schedule add`, `/mail send`, keyed
  web UI writes, `contracts.dispatch` and relayed approval actions.
- A chat reply or a notification that was rate limited (`429`) is retried and
  arrives once, waiting as long as the server's `Retry-After` asks on Slack and
  ntfy. A send whose outcome is unknown (a timeout or reset after sending, a
  `5xx`) is retried only where the receiver drops repeats (Discord bot posts,
  webhooks); otherwise it is kept as a failed notification marked "may have
  arrived", to resend by hand.
- A run interrupted by a restart is not retried on its own, and a due run
  starts as soon as a slot frees.
- Many failures that read as success now say what happened: unreadable files,
  undelivered answers, unfetched mail bodies, plugin and browser sign-in
  failures, service commands that left the service in the wrong state.
- Paired devices and members no longer see or control other principals'
  hosted sessions; an agent credential no longer claims approvals or cancels
  asks it did not raise.
- A remote artifact URL whose name resolves to a private or loopback address
  is refused.

### For contributors

- The measurement scripts (`bun run measure`, `measure:check`) and their CI
  job are removed.

## [3.3.4] - 2026-11-20

The full write-up is in
[docs/releases/3.3.4.md](https://github.com/mgd34msu/goodvibes/blob/v3.3.4/docs/releases/3.3.4.md).

### Fixed

- Save the rule an "Allow and remember" answer asks for before the approval is
  recorded as approved, on every route an approval is decided from; a rule that
  cannot be saved leaves the ask open and returns `REMEMBER_NOT_SAVED`.
- End the orderly stop before an update's handover after a minute, so an old
  daemon that cannot finish stopping exits and the service manager starts the
  new release; log each step of the stop as it starts.
- Stop recording a handover that worked as incomplete with updates paused: the
  service manager's stop of the old daemon under systemd is the requested
  restart, for an update and for a rollback. Record a receipt still waiting to
  be shown only once.
- Give `service restart` and the other blocking service commands up to two
  minutes, and say in words when a command was cut short instead of
  `command exited with null`.
- Stop retrying without pause a contract that can be neither started nor
  cancelled; it waits until released.

### Known

- The cause of one observed case of a 3.3.1 daemon using a full processor core
  after installing an update was not found. The one-minute bound on the stop
  before the handover now ends such a daemon and starts the new release.

## [3.3.3] - 2026-11-20

The full write-up is in
[docs/releases/3.3.3.md](https://github.com/mgd34msu/goodvibes/blob/v3.3.3/docs/releases/3.3.3.md).

### Added

- Add `KnowledgeService.scopeReadingsSettled()`, which resolves once the
  knowledge store's background ordinary-view readings are done.

### Changed

- Show each setting on one line in the settings screen, its name and its value
  in words; the section and key under each name are gone. Search still finds
  a setting by its key.
- Open the settings screen at once when `Open settings…` is chosen from
  `/settings`, with no form; `/settings open <where>` still works.

### For contributors

- The test runner sets no time limit; no test, file or run fails for how long
  it takes.
- Times in the speed table are printed and never judged; `measure:check`
  fails only on counts and bytes.
- The security audit job no longer decides `CI ok`.
- The measurement scenarios await the product instead of the clock.

## [3.3.2] - 2026-11-20

The full write-up, with upgrade notes and the list of removed and renamed
commands, is in
[docs/releases/3.3.2.md](https://github.com/mgd34msu/goodvibes/blob/v3.3.2/docs/releases/3.3.2.md).

### Added

- Add the setting `browser.network.pinned` (off by default): the agent's
  browser fetches every page request from the address that passed the
  destination check.
- Add the installer options `--no-auto-update` (`GOODVIBES_AUTO_UPDATE=0`) and
  `--from-dir <dir>` (`GOODVIBES_RELEASE_DIR`), which installs from a directory
  holding the release files with no request to GitHub.
- Add the operator methods `mcp.servers.trust.set`, `mcp.servers.role.set`,
  `mcp.servers.quarantine.accept`, `automation.schedules.preview`,
  `watchers.triggers.preview`, `authority.status`, `relay.codes.list`,
  `relay.codes.revoke`, `sessions.hosted.history` and `sessions.hosted.share`,
  and the browser sign-in endpoints under `/api/browser-session`.
- Add `/permissions never`, a rule that a command is never run in any mode.

### Changed

- Make the first run of `goodvibes` and `goodvibes-agent` three steps: pick the
  model, sign in or paste the key (checked with one request), then the
  conversation. It opens only when the session's model is not ready.
- Word every ask once in the daemon and draw it as the same card in the
  terminal app, the Agent, the web UI and chat channels: the question in a
  sentence, what the call acts on, and `No` as the selected button for anything
  that cannot be undone, money spent or a message sent as you. Refusing a call
  no longer cancels the turn.
- Open a short list of actions, and a form for the blanks, for every slash
  command; many commands were folded into others and every short alias is gone.
  `/config` is `/settings`. In the Agent, `Ctrl+P` opens the list of everything
  you can do and the workspace is `Ctrl+G`.
- Show the permission mode in force first on the status bar, and collect
  notices as a count that `Ctrl+N` opens. `Shift+Tab` changes the mode in both
  programs.
- Show agents, schedules and approvals waiting for you in one panel, Your
  agents (`F2`, `Ctrl+O`, `/agents`), and the web UI's Work view the same way.
- Show a failed turn as one row saying who failed, how often it was tried and
  what was changed, with keys to try again, use another model or see details.
  With a backup model set, a server error is retried once after 2 seconds and
  then moves to the backup; nine model calls made outside a turn fail over the
  same way.
- Show every setting by a name that says what it does.
- Give every approval a revision: approve, deny, claim and cancel require
  `expectedRevision`, and a stale or late answer is refused with the current
  state. In a group of daemons an approval can be answered from any node.
- Keep members, device tokens, grants, peer tokens, passkeys, spend, schedules
  and watchers of a group of daemons in one shared authority record; a revoke
  on any machine applies everywhere.
- Keep an answer owed to a chat, and channel messages, webhook messages and
  scheduled deliveries, across a restart; hold all new work during an update
  and run what arrived once afterwards. Lists are paged instead of cut off at a
  count.
- Page `inbox.list`, `companion.chat.sessions.list`, `knowledge.sources.list`,
  `knowledge.nodes.list`, `knowledge.issues.list`, `automation.jobs.list` and
  `automation.runs.list` with a cursor; `email.inbox.update` requires
  `uidValidity`.
- Rename `automation.schedules.enable` and `disable` to `resume` and `pause`,
  `mcp.config.reload` to `mcp.servers.reload`, and `mcp.servers.tools.deny`,
  `allow` and `clear` to `block`, `exempt`, and `unblock` or `unexempt`.
- Name the currency of every purchase, budget and spend, and mark a purchase
  bought only with evidence from the merchant.
- Write 1.5 KB instead of 121 KB to raise and answer an approval, one write
  fewer per chat message, and one database statement instead of sixteen to
  open the Agent workspace.

- Name the workspace packages `@goodvibes/*` (`@goodvibes/engine`,
  `@goodvibes/judgment`, `@goodvibes/tui`, `@goodvibes/agent`,
  `@goodvibes/daemon`, `@goodvibes/webui`) instead of `@goodvibes-jev/*`. The
  product names in release evidence and install records stay
  `@goodvibes-jev/tui`, `@goodvibes-jev/agent` and `@goodvibes-jev/daemon`, so
  an installed 3.3.1 updates to this release and this release rolls back to it.

### Removed

- Remove many slash commands and every short alias; the 3.3.2 notes list each
  removed or renamed command with what to type now.
- Remove the help and shortcuts overlays, the long `/setup` wizard, the Agent's
  Activity panel, and LM Studio's stateful chat continuation.

### Security

- Sign in to the web UI with an HttpOnly, SameSite=Strict cookie; nothing
  token-shaped is written to browser storage, and the page is served with a
  content security policy. The web UI asks you to sign in once more.
- Keep notification webhook addresses and ntfy topics in the secret store, and
  print every stored value as `[secret NAME]`.
- Refuse card details over a plain network connection.
- Check every request the agent's browser makes, not only the first.
- Never grant ownership from a chat set up for review; a model can no longer
  run `/managed apply`, `/settings-sync pull` or `/services trust`.
- Check a method called through the generic invoke route or the WebSocket
  against the same caller as its REST route.

### Known limits

- Plugins run inside the program; a plugin's trust tier is not a sandbox.
- The patched `picomatch` is not bundled for npm consumers of the engine
  package (GHSA-fc5q-39xc-vjpf).
- Benchmark verification is not isolated on macOS, native Windows, or Linux
  without bubblewrap.
- No kept test covers the browser tool's per-request checks.
- On Apple Silicon Macs, stopping or restarting the daemon can occasionally end
  in a crash, unchanged from 3.3.1.

## [3.3.1] - 2026-11-18

The full write-up is in
[docs/releases/3.3.1.md](https://github.com/mgd34msu/goodvibes/blob/v3.3.1/docs/releases/3.3.1.md).

### Changed

- Make OpenAI one provider with two ways of signing in, a ChatGPT
  subscription and an API key, and one model list. Requests use the
  subscription when it is set up, otherwise the API key; with both, a request
  the subscription fails is asked again of the same model through the API key
  before any output reached you, and the turn says so once. Subscription usage
  has no per-token price; embeddings and the Batch API need the API key.
- Take every provider's model list from the provider: its own listing, else
  its last listing saved on disk, else the pinned model catalog. A model OpenAI
  lists that the catalog does not know yet can be selected, marked
  unclassified. Lists are read in the background at start (a list less than a
  day old is reused), after a sign-in or sign-out, when a model list is
  opened, after a refusal of an unknown model (at most once a minute per
  provider) and, in `goodvibes`, on `/refresh-models`.
- A failed turn no longer moves to a model chosen by its place in the model
  list. It tries the same model on another sign-in of the provider, then only
  the models in the new setting `provider.fallbackModels`, in your order
  (empty by default); otherwise it stops and says why and what to do next.
- `goodvibes status`, `goodvibes doctor` and `goodvibes-agent status` show the
  configured provider's sign-ins in the order requests use them and where its
  model list came from and how old it is.

### Removed

- Remove the `openai-subscriber` provider. A setting or saved model that names
  it is not rewritten: the terminal apps run on another model for that session
  and say so, and a daemon turn fails with an error naming the model. Change it to
  `openai:<model>`. A ChatGPT sign-in made with 3.3.0 keeps working.

### Security

- Replace credential-shaped sample values in the product's own fixtures and
  proofs with generated placeholders or published test values; the project's
  checks now refuse such values in source. One of them, shaped like a Telegram
  bot token, was in the 3.3.0 source and binaries; it is not a working token
  (Telegram's API answers 401 Unauthorized for it) and needs no action.

### Known limits

- On Apple Silicon Macs, stopping or restarting the daemon can occasionally end
  in a crash; it was observed once in 32 shutdown checks in CI up to the 3.3.0
  release (not once in 26, as the 3.3.0 notes said).
- The shape of the ChatGPT subscription's model list and the wording of its
  refusal for a model the plan does not serve were not verified against the
  live service.

## [3.3.0] - 2026-11-17

The full write-up, with upgrade notes and measured speed figures, is in
[docs/releases/3.3.0.md](https://github.com/mgd34msu/goodvibes/blob/v3.3.0/docs/releases/3.3.0.md).

### Added

- Add the permission modes `ask-me`, `jev-decides` (the default), `just-vibes`
  and `yolo` to `permissions.mode`. Code settles facts (reads, edits inside the
  workspace, calls a saved rule covers) with no model request; owner-only items
  (granting access, loosening a setting, an "always ask me" rule, a change
  asked for from a channel, an unrecoverable deletion the program recognises
  in shell commands, file operations and operator methods, a new recipient,
  untrusted-derived content, a contract change) come to the owner and are never
  answered by Jev; Jev answers judgment calls with a deadline and a fallback.
  `--just-vibes` and `--yolo` pick a mode for one launch.
- Ship a passing gate calibration record for the hosted endpoint and
  `jev-latest`; the unchosen default `jev-decides` lets Jev decide only when
  every target a decision can reach matches it, and otherwise asks as `ask-me`
  does.
- Add `/decisions` (what Jev decided for you, with undo, never, always and
  ask) and `/held` (what `just-vibes` held, to approve or set aside).
- Attach one decision object (state, who decided, reason, next step) to every
  tool result that is not a plain success.
- Add `goodvibes acp`, which runs GoodVibes as an Agent Client Protocol agent
  over stdio, and `goodvibes-daemon mcp serve`, which serves a running
  daemon's operator methods to an MCP client over stdio; methods that change
  state or are marked dangerous are served only with `--allow-write` or
  `--allow-destructive`.
- Add one owner inbox per home, shared by the daemon, both terminal apps and
  the web UI, with `/questions` (alias `/inbox`); the `query` tool leaves the
  owner a question and the answer reaches the asking agent or session.
  Contract questions and held channel senders wait there too.
- Run independent tool calls of one model response side by side, capped by
  `runtime.maxParallelToolCalls` (default 8), with results returned in the
  order issued.
- Send less common tool definitions as one line each; the first call to one
  returns its full definition.
- Add per-tool MCP rules: `/mcp deny <server> <tool> [--keep]` (which only
  ever tightens), `/mcp allow <server> <tool>` and `/mcp clear <server> <tool>`
  (which lifts any rule on the tool), also in
  Settings, the `/mcp` form, the daemon routes and the web UI. An allowed tool
  is not held to the server's path and host scope.
- Add a `screening` field (`screened`, or `not-screened` with a reason) to mail
  inbox rows, and build the mail inbox unscreened when no screening route is
  available.
- Offer the owner, once per limit, to set a spending limit the first time a
  purchase meets it at 0. Add `payments.confirmEveryPurchase` (off by default)
  and standing authorisations for scheduled purchases (`/payments standing`).
- Add `judgment.decisionDeadlineMs` (default 1500 ms) for decisions a person or
  tool call waits on.
- Add the shared work plan (`~/.goodvibes/work-plans.sqlite`) with the
  `work_plan` tool, `/work-plan` in the terminal app, `/workplan` in the Agent
  and the web UI Work Plan view.
- Add `/trust workspace trusted|restricted` to the Agent.
- Add `docs/exit-codes.md`, one table of exit codes for every program.
- Pin the model catalog to one models.dev snapshot checked by SHA-256.

### Changed

- Rename the `judgment.policy` values to `Hybrid` (the default), `Decision
  Model Only` and `No Decision Model`, and read a saved `Default - On`,
  `Preferred` or `Classic - Off` as `Decision Model Only`, `Hybrid` and `No
  Decision Model` without rewriting the file. With no decision model set, every
  policy runs without one and reports nothing as an error; the products always
  say when no decision model is in use.
- Read saved `permissions.mode` values from earlier releases as the new modes
  (`safe-owner` as `ask-me`, `safe-jev` as `jev-decides`) without rewriting
  the file.
- Load no repository `hooks.json` and start no MCP server a repository's
  `.mcp/mcp.json` or `.goodvibes/mcp.json` names until the workspace is
  trusted. Keep workspace trust in the user's own register.
- Limit a project settings file to display, behaviour, contract, worktree and
  stricter permission settings; a project's `services.json` and secret store
  add only what the owner's own store or confirmation allows.
- Buy within the owner's limits without asking, after a veto window; outside
  them, stop and name the limit and by how much. Apply the per-purchase
  ceiling to the total, and the card's issuer cap and the default card.
- Make `Shift+Tab` change the mode of the current session only.
- Make `/mode quiet|balanced|operator` the one print level in both terminal
  apps.
- Record a call that a lower layer settled as that layer's decision, never as
  the owner's approval.
- Store daemon sessions per session with messages appended; move a 3.2.0
  session store to the new layout on first start.
- Keep the knowledge store in one SQLite file; upgrade a 3.2.0 store in place
  after taking a copy.
- Have the daemon write and refresh its own service definition; the release
  installer calls `install-service` and `refresh-service`. The service has one
  name: `goodvibes.service` on Linux, `sh.goodvibes.daemon` on macOS.
- Answer 409 `DECISION_MODELS_DISABLED` when a daemon feature needs a decision
  model and none is in use.
- Stop rewriting old settings keys at load and moving settings or credentials
  between stores at start; unknown keys are reported.
- Clean up worktrees at every start without removing one that holds
  uncommitted or untracked changes; never force a removal; save commits on a
  detached HEAD to a `goodvibes/saved-<commit>` branch before removing the
  folder; delete a branch only when merged; show on the main screen of both
  terminal apps at start, in `/status` and in the daemon's log what
  was removed and what is kept for the owner's decision, with the commands to
  save, keep or discard it.
- Show notices that need the owner (errors, warnings, offers such as restoring
  an unsaved session, settings values ignored or read under a new name,
  update results, start-up faults) on the main screen of both terminal apps,
  start-up included; a `panel` target the owner chose keeps them in the
  Activity view except errors, warnings and anything waiting for an answer.
- Give the browser tool's start its own 20-second deadline, with an error that
  names the browser, whether its process started or ended, its last lines and
  the next step; end a read of a page whose script is stuck after 15 seconds.
- Make an ordinary read cost no decision-model request (one before), a
  twelve-call turn 2 decision requests instead of 16, a 200-record knowledge
  search 24 instead of 200 and an Agent route plan 3 instead of 614, as counted
  by the repository's measurement harness; `status` and `--version` start in
  a fifth to a third of the time, run from source.
- Stop rewriting the whole session store on every heartbeat and message, and
  the whole mail record file on every inbound email.
- Rewrite the test suites to 151 files (142 in the default suite with 475
  cases), each opening with the risk it proves; CI runs 12 jobs, seven of
  them `bun run validate --job <job>`.

### Security

- Make a pairing link or QR code pair one device and carry nothing else;
  revoking a device revokes the tokens it minted and ends its open
  connections.
- Limit sign-in attempts per address; treat only a direct connection from the
  same machine as the owner's machine.
- Let each signed-in user read only what their role allows, in requests and in
  event streams.
- Never send a call whose arguments hold a credential to the decision model.
- Keep fetch off private-network hosts the owner has not listed.
- Authenticate Teams activities on every request.
- Patch the glob-matching library the build tools and bundled language servers
  use so a crafted pattern cannot stall them; the dependency audit fails if any
  installed copy lacks the patch.

### Removed

- Remove the output modes (`default`, `vibecoding`, `justvibes`).
- Remove the `team`, `packet` and `worklist` tools and stop reading their
  files; agent cohorts, spawn context and the work plan do their jobs.
- Remove `payments.checkout.fillCard`; the daemon-run purchase types the card.
- Remove `goodvibes-daemon migrate-service`, the handling of earlier daemon
  service names, `/triggers migrate` and the trigger migrate method.
- Remove `MANAGED_DAEMON_SERVICE_NAME` and `LEGACY_DAEMON_SERVICE_NAME` from
  `platform/runtime/client`. `DAEMON_SERVICE_NAME`, `DARWIN_DAEMON_SERVICE_LABEL`
  and `resolveDaemonServiceDefault(platform?)` in `platform/daemon` name the
  daemon's service; `resolveDaemonServiceDefault` no longer takes a home
  directory.
- Remove the `config` form of `/mcp deny`, the feature flag `killed` state and
  the state inspector.
- Remove the settings `controlPlane.allowRemote`, `email.*`,
  `surfaces.email.imapHost`, `imapPort`, `imapUser`, `imapPassword` and
  `username`, `google.credentials.migratedFrom`, `google.oauth.refreshToken`,
  `notifications.burstCooldownMs`, `notifications.burstWindowMs`,
  `permissions.backgroundAgents`, `release.channel`, `sandbox.replIsolation`,
  `sandbox.vmBackend`, `sandbox.windowsMode` and `tools.contractVerification`.
- Stop reading data the product no longer uses: `queries.json`, the team,
  packet and worklist files, `triggers-v2.json` and `triggers.json`, per-app
  `memory.sqlite` files never folded into the shared store, transcript
  journals, the old shared recovery directory and single-file companion chats.

### Known limits

- On Apple Silicon Macs, stopping or restarting the daemon can occasionally end
  in a crash instead of a clean exit, after shutdown has begun (observed once in
  26 shutdown checks in CI). The cause is inside the runtime the daemon is
  built on and is not yet identified; start the daemon again if it is not
  running. Tracked for the next release.

## [3.2.0] - 2026-11-13

### Added

- Add `defineLifecycle` to `platform/utils`, with `LifecycleMachine`,
  `LifecycleTransitions`, `LifecycleCheck` and
  `IllegalLifecycleTransitionError`. A lifecycle declares the legal moves of a
  status once; a refused move reports the current state and the moves that
  remain.
- Export lifecycle tables from the modules that own each record, including
  tasks, agent runs, triggers, work items, MCP servers, plugins, compaction,
  automation runs and jobs, batch jobs, knowledge job runs, work proposals,
  watchers, sandbox sessions, pair requests, idempotency records, cost rows,
  worktrees, work-plan tasks and native conversation turns.
- Export `canRetry`, `canMirror`, `RETRYABLE_TASK_STATES`, `derivePlanStatus`,
  `checkReset`, `TriggerManager.resetRefusal`, `WorkflowManager.cancelRefusal`
  and `reopenFailedRepairPlanning`.
- Add `registrationTimeoutMs` (default 15 seconds) to relay daemon
  registration and an optional retry policy to the follow-up runtime.
- Export `MODAL_NAMES`, `ModalName`, `isModalName`, `isModalActive`,
  `HostPairingPreview` and `ModelPickerModal.popLevel()` from the terminal
  shell.
- Back up every file the release installer replaces and restore it when
  installation fails or is interrupted by Ctrl-C, a termination signal or a
  closed terminal. Claims are released and the retry command is printed. When
  a file cannot be restored, the installer prints one restore command per file.
- Roll back a checkout installation interrupted by Ctrl-C or a termination
  signal: restore the previous version, restart the service, release the locks
  and exit with status 130 or 143.
- Record the owning process in install and uninstall locks. A lock left by a
  dead process is reclaimed; a lock held by a running process is refused with
  its pid.
- Resume `goodvibes-daemon migrate-service -y` when the managed unit is already
  installed, running and identical, so only the retirement of the old unit
  remains.
- Show a "Retry connection" button on the WebUI native intake form after a
  failed connection.
- Add `--jobs=N` to the shared test runner for per-file parallel runs.

### Changed

- Refuse status moves that a record's lifecycle does not allow, and name the
  current status and the legal moves in the refusal. Affected actions: answer
  or close on a closed query, publish on a published packet, cancel on a
  finished workflow, reset on a running, fired or cancelled trigger, commands
  in a stopped sandbox session, resolving an undelivered work proposal,
  queueing an already queued channel draft, `start` and `pause` on research
  runs in the wrong status, marking an unreviewed research source as used, and
  reversing a decided document suggestion.
- Refuse a daemon API retry of a task that is not failed or cancelled with
  status 400, before any agent is started.
- Return a hosted ACP agent to `idle` after a cancelled turn instead of
  `stopped`, and emit one terminal event per ACP subagent run.
- Treat `failed` as final in the realtime transport: disposing a failed
  connector no longer emits `disconnected`.
- Report audio stream release errors from wake-listener and push-to-talk stops
  through the failure callback instead of rejecting the stop call.
- Give up on an MCP stdio server that exits before completing negotiation
  after three restart attempts instead of restarting it indefinitely.
- Retry an undeliverable follow-up at most five times with doubling delay,
  then drop it and notify the user.
- Close and retry a relay connection that has not registered within the
  registration deadline or that receives an error before registering.
- Bound Agent shutdown at 10 seconds. When the deadline is reached the
  recovery snapshot is kept and a restart onto an updated program is skipped.
- Complete a checkout installation when the TUI pairing helper exits with
  status 75 for an unfinished earlier attempt, and print the pairing command.
- Stop the release installer before any change when leftover
  `.goodvibes-previous` backups exist, listing all of them with the command
  that removes them.
- Publish companion files before the main program in the release installer,
  and remove a replaced WebUI or browser-driver directory once installation
  has finished.
- Leave a hand-started daemon or agent running when its arguments contain
  spaces or wildcard characters, and print a quoted restart command.
- Narrow `closeModalByName`, `reopenModalByName`, `getActiveModalName` and
  `TerminalInputHandlerState.modalStack` to `ModalName`; `reopenModalByName`
  returns a boolean.
- Reuse SHA-256 digests for response-completion contract listings while the
  value is unchanged, and reuse the verified hash of an installed wake-word
  model file while its device, inode, size and timestamps are unchanged.
- Replace the test runner with one small shared runner that gives each run its
  own temporary directory and takes no repository-wide lock. Reduce push CI
  from about 106 jobs to about 40 and the workflow count from 17 to 9.

### Fixed

- Keep cancelled agent runs cancelled when their executor rejects afterwards,
  and keep the first error of a run that already failed.
- Keep finished tasks final: late runner reports no longer change a task or
  its end time, and the session task graph ignores updates for settled tasks.
- Return an execution plan to active when unfinished work reappears after it
  was marked complete or failed.
- Keep finished tool calls, cancelled tool executions, cancelled cost rows and
  completed idempotent requests from being overwritten by later events.
- Finish a background process entry whose output collection failed once its
  process group is confirmed gone.
- Stop re-running a killed work item whose run throws afterwards, and ignore a
  turn-end event for a hosted session that is not running.
- Remove cancelled agents from the fleet overlay and stop stream retries from
  reviving finished entries.
- Keep a watcher stopped or removed when a run that was in progress finishes.
- Return the stored compaction status to idle after a below-threshold check
  and after a completed run.
- Record the error and disable a plugin whose unload throws instead of leaving
  it `unloading`.
- Prevent an automation start that was still loading when stop ran from
  marking the manager running, and keep cancelled check-in and job runs
  cancelled when their work finishes.
- Send an automation delivery even when recording the start of the attempt
  fails.
- Leave a fired or cancelled trigger unchanged on cancel, without adding
  skipped runs to its history.
- Keep a batch job cancelled when it is cancelled during provider submission.
- Stop reporting deliberate Slack and Discord stops as lost connections,
  ignore events from superseded sockets, share concurrent starts and cancel a
  start when stop is called during it.
- Close an MCP connection that completes after its server was stopped, without
  announcing it or scheduling a reconnect, and stop treating a process ended
  by a signal as connected.
- Return a delegated Telegram request to the owner when its decision step
  fails, and keep its recorded state when a cancel or denial arrives late.
- Connect a realtime connector once when it returns no cleanup function.
- Allow a cluster node to start again after its transport failed to start.
- Report a daemon host whose startup failed as `failed` before it closes.
- Retry inbox eligibility probing after a failed registration instead of
  stopping silently.
- Leave a verified, expired or rejected pair request unchanged on reject.
- Record knowledge job runs left `queued` or `running` for more than six hours
  by an exited process as `failed`, and record a run as `failed` when its
  start cannot be written.
- Accept the permission tightening that saving a secret applies to the project
  `.goodvibes` directory, so the project planning registry keeps opening in
  the same process.
- Always finish wake-listener and push-to-talk stops in a stopped or idle
  state, and return the captured push-to-talk utterance when the stream fails
  to release.
- Recover terminal wake listening after the detector fails while starting.
- Keep the WebUI wake host suspended while push-to-talk holds the microphone,
  restart listening when a latch is cleared, release a microphone lease when a
  start is cancelled and stop playback with a message when reply audio cannot
  be queued.
- Keep the WebUI "stopping" status until the turn ends, keep a finished turn's
  outcome against a late error, and stop counting earlier replies as the reply
  of a turn started by another client.
- Show fixed messages instead of raw daemon error responses on WebUI live
  update streams, and say when reconnect attempts have run out.
- Report the recorded outcome of a WebUI pairing link when a view is reopened
  instead of repeating the hand-off, and keep a phone node connected when a
  re-pair fails while a valid pairing is stored.
- Ignore late results in WebUI views after the operator has moved on: hosted
  session kill, dates preview, chat search, attempt comparison, hunk revert,
  queued message edit, pairing token rename and the library add-memory dialog.
- Keep typed text in the WebUI owner profile when a save is refused, block
  session rewind controls while a rewind is applied, keep the hunk comment
  sheet open while sending, clear the "New chat" label after navigating back
  to a session and clear the composer press-and-hold timer.
- Close a WebUI relay client that is dropped for lack of a stored pairing, and
  log a failed service worker precache.
- Step back one level per Escape in the terminal model picker, and stop
  leaving dead entries on the terminal dialog stack.
- Release keyboard input and print a message when a terminal host pairing
  preview fails, clear the pending line of a work submission that ends without
  a result, and apply only the most recent MCP workspace refresh.
- Run every subscription clean-up on Agent exit so one failure cannot skip
  saving the session.
- Prevent a queued Agent channel draft from being delivered twice, keep sent
  drafts final and allow a draft queued for 10 minutes without an outcome to
  be queued again.
- Restore the previous macOS LaunchAgent when a rewritten one cannot be
  loaded, state what an interrupted uninstall already did, and allow the
  checkout uninstaller to run again after a partial uninstall.
- Stage the TUI package postinstall binary beside its destination and rename
  it into place, so an interrupted run keeps the previous binary.

### Removed

- Remove `suiteWorkflowProblems` from the toolchain package and
  `runOwnedTestChild`, `withRunTmpDir`, `OwnedTestChildResult` and
  `OwnedTestChildStop` from the toolchain test-runner entry point.
- Remove about 65 MB of recorded readings fixtures and the scripts that read
  them. `internal-id:check`, `credential-scope:check` and `error:check` are
  now rule checks with no stored state.
- Remove the root scripts `todo:check`, `types:resolution-check`,
  `package-readmes:read`, `credential-keys:read`, `error-kinds:read` and
  `static-source:read`.
- Remove the diagnostic and one-off verification workflows, their scripts, the
  unused reusable workflows and the test runner's lock, watchdog, ceiling and
  temp-registry layers.

## [3.1.6] - 2026-11-12

### Fixed

- Reduce repeated permission-owner validation during contract worker file
  searches. Read-only checkpoints briefly reuse completed checks while
  retaining cancellation checks and complete validation before returning results.
- Show elapsed time for tool calls running longer than a minute on agent
  progress lines and record diagnostic log notices.

## [3.1.5] - 2026-11-11

### Fixed

- Build release assets directly from the version tag and remove the prior-CI
  commit gate and artifact reuse tooling. Fresh-install and upgrade checks
  still finish before publication.

- Start contract planning with complete directory-based filename catalogs and
  read source contents and symbols as needed. Review catalogs retain every
  captured path, including dotfiles and files without extensions.
- Focus plan repairs on the previous plan, original requirements and listed
  problems without resubmitting the full repository map or review catalog.
- Stop repairs that repeat the same unresolved planning state. Native plans
  returned for revision must change before another acceptance decision.
- Checkpoint active planner agent IDs immediately and wait for admitted planner
  work and cleanup to drain during cancellation.

## [3.1.4] - 2026-11-11

### Fixed

- Restore Shift-uppercase input across terminal text fields and balance keyboard
  mode ownership during startup, external editing and shutdown.
- Keep contract execution mode and owner context valid until the actual work
  drains, preventing delayed planner and worker tools from being refused after
  their admitting invocation finishes.
- Keep terminal input responsive during large contract reviews by yielding
  between file observations and avoiding repeated parsing of owned checkpoints.
- Preserve complete review evidence in a smaller decision request and halt
  verification after decision-model failure instead of repeatedly retrying it.

## [3.1.3] - 2026-11-11

### Fixed

- Pack complete Agent catalog entries into fewer source-screening requests while
  preserving original query and evidence values, input limits and lifetime checks.
- Apply the same descriptor-only screening result validation to structured
  readings and catalog readings, retaining bounded refusal causes and cleanup.
- Prevent generated knowledge review IDs and Git revision evidence from causing
  accidental payment-card refusals during knowledge review and contract repair.
  Preserve stored revisions and screening of user-supplied card material.

## [3.1.2] - 2026-11-10

### Fixed

- Allow standalone audible bells through the shared full-screen output guard.
  Completion and approval notifications work in TUI and Agent while direct
  diagnostic text and cursor controls remain captured above the footer.

- Drain accepted Home Graph reads and updates, knowledge startup and owned
  enrichment before closing their stores. Shutdown cancels active map readings
  and discards late results. Embedded daemon facades clean up supplemental
  knowledge resources without stopping borrowed host services.

- Reduce repeated database revision reads during Home Graph scope checks.
  Reuse checks only within the same synchronous read; changes and replacements
  still invalidate retained evidence after a write or asynchronous wait.

- Preserve contract and workstream restart checkpoints when the runner shuts
  down. Retiring its source signal no longer records an owner cancellation or
  kills saved work before recovery. Clean worktrees awaiting verification also
  survive shutdown. Explicit owner cancellation still cancels.
  Captured input invocations retain the original cancellation reason.

- Include compiled reader metadata in Darwin native execution archives and
  validate its source and complete payload cohort after relocation.

- Remove repeated filesystem traversal and redundant fresh-database migrations
  from native daemon startup.

- Report Decision Router readiness through the runtime metadata used by the
  model selector. A configured General route can be selected without assigning
  credentials to the virtual provider; answering providers keep their own
  authentication requirements.

- Reuse completed native schema validation only for unchanged accepted SQLite
  bytes and their original file. Writes and file replacements require fresh
  validation. Repeated reads no longer rehash unrelated saved records.

- Connect the TUI's `/triggers` command to the selected paired daemon for status
  and explicit migration. Agent continues to use its own local supervisor.
  Both paths preserve owner acknowledgement and current connection checks.

- Reuse an authentic native record's existing validation during its synchronous
  schema read. Repeated settlement reads retain full value checks without
  recomputing that record's request and publication hashes.

- Compare complete knowledge record representations, including named array
  fields and sparse slots, when checking whether captured evidence is current.
  Reuse the existing representation cache without adding hashing.

- Reuse the existing work identity for fresh native criteria references. A
  surviving native checkpoint prevents another execution of the same work
  attempt even if its intent and execution journals were lost or its earlier
  criteria reference differs.

- Drain an older Telegram webhook retraction before registering its replacement.
  A delayed disable request cannot remove the newer registration or overwrite
  its status, and retained Telegram updates are not discarded.

- Bind saved inbox triage labels to their original provider and account as well
  as the message preview. Account changes cannot inherit another account's
  labels, and reading the inbox does not rescore or rewrite old receipts.

- Track injected code using its actual captured file revision and index
  generation. Unchanged code stays deduplicated and changed code can be
  included again without restoring content hashing.

- Wait for the durable cancellation checkpoint before acknowledging a contract
  cancelled during creation. Preserve the execution lease after a failed save
  while allowing drained executor work to finish joining.

- Publish release archives, companion files and metadata through unique staging
  directories without replacing existing outputs. Failed or concurrent builds
  preserve files that belong to another invocation.

- Keep card-field input capture separate from its judgment result. Preserve
  distinct receipt-bearing recipients on the same payment channel, and declare
  reader compatibility before saving or adopting those checkpoints.

- Screen unproven canonical source writes before reporting a stale source
  revision. Reuse the WebUI archive's original release checksum and stop
  computing an unused checksum of the native artifact receipt itself.

- Stop fleet polling before shutting down the trigger manager and waiting for
  its active children, preventing reads against the closed store during daemon
  shutdown.

- Attach trigger controls to the existing catalog entries during daemon boot,
  and validate stored triggers through the current recovery parser during
  migration and sweeping.

- Preserve reviewed Home Graph quality issue identities during refresh and
  restart. Omit absent reading IDs from saved provenance, and import objects
  shared between entity/helper groups once while retaining both memberships
  and the last supplied value.

- Project the known legacy work-import manifest transform into its transport
  schema before Zod rejects it. Contract generation and product imports work
  while the host retains complete manifest validation and rejects unrelated
  unrepresentable transforms.

- Validate the decision response inside its request-ID wrapper. Valid backend
  answers are no longer rejected as malformed envelopes; request correlation
  and answer validation remain intact.

- Expose local decision call-volume alert budgets in Judgment settings across
  the terminal products and WebUI. Persist and apply changed settings to the
  running monitor, and stop its timer and subscription before the log closes.

- Remove hash-derived Home Graph quality issue IDs and comparison digests.
  Reuse saved subject/code identities and track quality lifecycles through actual
  node revisions and saved history. Equivalent unchanged evidence preserves
  reviews; deleting and recreating a source starts a new lifecycle. Preserve
  earlier explicit reviews conservatively when their original history is absent.
  Publish node/history changes atomically and declare the new reader requirement
  before saving revision-aware issues.

- Remove Home Graph triage content hashing. Reuse settled readings only while
  their original live issue, node, provider and complete relevant input remain
  unchanged. Restart or provider replacement requires a fresh reading even when
  the model name stays the same. Keep explicit operator reviews and preserve
  acknowledged writes if later cache readback fails.

- Drain rejected work thrown by synchronous decision-source restrictions before
  reporting the retired source. Refused capture, retry and recording checks
  cannot leave a separate rejected promise unobserved.

- Refuse decision responses that report Kev-style top-level truncation or
  unequal original/used state-token counts. A configured fallback receives the
  complete original evidence; malformed truncation metadata cannot pass.

- Remove unused contract-check evidence digests from passing and ordinary
  failing checks. Retain the saved unchanged-evidence comparison only for native
  uncertainty that must remain held after restart. Earlier stored digests remain
  readable. Update inspection, work receipts and WebUI together, and declare
  reader compatibility before saving the changed check shape.

- Preserve the Home Assistant installation when syncing through a recognized
  space alias with a different prefix case or display spelling. Reuse the same
  saved objects instead of rewriting their installation metadata.

- Reject missing or mismatched native work proofs before hashing their current
  source. Reuse one actual goal-source comparison within a verification, while
  retaining the saved proof and answer checks required for settlement.

- Reuse Home Graph source IDs and URLs by their saved role and locator instead
  of hashing them. Preserve explicit snapshot replay and distinct capture
  events; keep earlier sources unchanged. Hold ambiguous or unsupported records
  before publication, retain artifact ownership through ingestion, and clean
  superseded owned artifacts only after their references have been released.

- Return the committed knowledge import receipt when a completion observer
  throws, and observe async notification failures without waiting on them.
  Later memory-sync failures remain visible without a false extraction-failed
  event after publication.

- Compare exact source windows and their original policy files when preparing
  or reusing static-check readings, without whole-file or policy hashes. Offline
  advisories keep the same source scopes, and changed source or policy requires
  a fresh reading. Store repeated source strings once without replacing them
  with digest identifiers.

- Preserve the actual checkpoint read when quarantining malformed contracts,
  without replacing earlier forensic copies. Apply the existing owned archive
  retention across both checkpoint directories, and preserve unknown or newer
  formats. Checkpoint reads keep their original file checks after closing.

- Apply synchronous caller restrictions before URL or artifact ingestion starts
  and throughout finalization. An async restriction cannot be ignored before
  storage initialization or outward work, and changing the caller retires it.

- Recognize the current original-obligation completion receipt when reporting
  completed work. Keep earlier receipt checks and refuse mixed or unknown formats
  instead of falling back to a weaker saved review.

- Hold knowledge extraction when caller or retained restrictions return a
  promise or another value. Observe rejected work without treating it as
  permission, and recheck restrictions after the readability model returns.

- Retain the exact static-check policy source and original file observations
  through each preparation or checker pass. Recheck those files after callbacks
  or waits; changed or replaced policy files cannot publish or reuse a reading.

- Exercise Home Graph publication interruptions at the actual artifact lease
  boundary, and finish async fixture disposal before deleting its directories.

- Reserve full contract IDs before placement or owner startup, and publish the
  initial checkpoint exclusively before registering execution. Preserve existing
  history, refuse concurrent creation and keep earlier contract IDs readable.

- Match Agent end-to-end completion fixtures to the actual text-only target
  adapter and remove diagnostic-only payload hashes. Saved static-source checks
  compare the complete captured request, questions and answer metadata directly;
  mismatched recordings cannot be reused. Historical captured wire records remain
  intact.

- Skip repair-candidate hashing for shared/session work, whose planner output
  cannot be reused after restart. Keep the existing saved comparison only when
  an immutable worktree result actually supports candidate reuse.

- Apply the same decision endpoint validation in settings, terminal selection
  and transport. WebUI destination/provider changes disable the previous target
  credential until the user explicitly chooses it; invalid addresses make no
  credential-setting write.

- Match Home Graph objects by their saved space, kind and original object ID,
  preserving existing IDs and URLs across renames and restarts. New nodes use
  full opaque IDs; missing-object reads create nothing. Snapshot links and
  device passports use the same identities, and ambiguous saved matches hold.

- Count retention space only after a selected original file is removed. Failed
  age deletions remain in the size budget; failed unlinks no longer stop later
  cleanup early. Preserve replaced directories and aliased, linked or foreign
  files, and avoid counting the same selected file twice.

- Hash complete native operation input only when saving or matching an actual
  deferred decision. Ordinary decision history reuses its existing action
  incarnation; saved deferred comparisons and exact live claim guards remain.

- Compare live private-source screening inputs directly without hashing for
  in-flight deduplication. Only releasing an uncertain source retains a compact
  commitment after discarding its raw text. Compare later potentially matching
  inputs once per capture; changed input remains eligible and prior refusals
  survive Classic fallback. Completed unchanged projections remain usable.

- Set up native configuration after the installer releases its completed suite
  claims, install required vector companions on macOS as well as Linux, and
  let the suite updater own WebUI replacement without a second boot download.
  Keep the selected WebUI directory through updates and rollback.

- Keep Decision Router previews inside the configured minimum context budget
  and remove classification-only context from the answering adapter request.
  Preserve the original conversation and tool arrays for the selected model.

- Remove formatted read-output hashing at creation, clipping and evidence
  projection, including checksum recomputation for earlier saved observations.
  Keep versioned line and truncation metadata with the retained tool result.
  The native owner compares returned rows against immutable source; a checksum
  serialized alongside that same text does not establish its authenticity.

- Preserve Sol xhigh and max effort choices when cached catalog rows list only
  high or incorrectly disable reasoning. Apply the documented exact-model
  controls to catalog and synthetic model surfaces while honoring explicit
  endpoint restrictions and retaining the saved user preference.

- Sync Home Assistant helpers alongside entities, preserve omitted snapshot
  groups and their original source evidence, and refuse unidentified input before
  writing a partial snapshot. Membership-only updates preserve saved device
  fields, native JSON values and review decisions.

- Reuse durable contract filename digests for original immutable keys instead
  of repeatedly hashing the same four references. Preserve existing receipt and
  lease filenames, and reject changed or accessor-backed key captures.

- Reuse semantic entities, source gaps, wiki pages, intrinsic subject gaps,
  their issues and refinement tasks by exact saved role and scope. New labels
  use full opaque IDs without hashing titles or related IDs. Preserve unrelated
  historical labels, operator decisions and terminal task lifecycles; hold
  ambiguous saved matches. A versioned source/subject index bounds lookups and
  preserves original v14 data during the v15 migration.

- Keep exact Unicode, punctuation, case, qualifiers and subject sets when reusing
  semantic facts. New facts use full opaque IDs; existing facts keep their saved
  ID only after an exact stored claim and scope match. Ambiguous historical
  origins and unknown identity formats remain held. Device profile pages use
  their actual prepared fact identities through selection and publication.
  Enrichment freshness uses original saved source/extraction revisions; old text
  commitments are read only for actual historical cache records.

- Preserve shared artifacts during HomeGraph resets and failed multimodal
  writeback. Cleanup now checks original files and saved references across all
  configured knowledge stores, with separate counts for retained candidates.
  Keep analysis publication owned through ingestion and preserve full generated
  analysis IDs.

- Keep generated knowledge pages separate for each space and target, including
  All spaces. Preserve older pages with unknown scope and offer explicit WebUI
  inspection. Fix projection item and dashboard dispatch, selected-result
  display, and GraphQL/job response diagnostics.

- Reuse generated artifacts only when their complete bytes, filename and MIME
  type match. Retain publication ownership through the graph commit, and check
  persisted references across wiki, Agent and HomeGraph before cleanup. Batch
  native reference reads, retry after clean writes, and drain cleanup on shutdown.

- Preserve full generated UUIDs for knowledge sources, extractions, nodes, edges,
  issues and job records. Distinct UUIDs sharing the former eight-character
  prefix can no longer overwrite unrelated rows through their generated IDs.
  Existing saved identities and explicit updates retain their original IDs.

- Store terminal historical-import recovery in one shared SQLite journal with
  exact workspace/project slots instead of digest-derived filenames. Status
  reads create no state. Preserve existing journals and unknown requests, refuse
  conflicting copies, and bind writes/recovery to the original private file,
  selected configuration and installed reader capability.

- Compare exact historical-import source images and duplicate fields instead of
  hashing them. Fresh preparations and explicit work sources retain opaque
  revisions with their complete original saved records; earlier independently
  saved commitments remain readable. Live checks preserve immutable originals,
  and new ledger writes establish the matching installed-reader capability
  before publication.

- Match native inbox triage labels to the original account and message revision
  instead of hashing private previews. Changed messages withdraw stale labels;
  settled receipts retain ordinary source references, while held or unavailable
  attempts and dry-run previews retain no content commitment. Existing receipts
  remain readable without inventing new source authority.

- Retain original file observations for contract review, input indexes and dirty
  tree baselines instead of repeatedly hashing live source. Changed files retire
  current evidence. Earlier independently saved byte commitments remain checked,
  and copied or imported records cannot acquire native file ownership. Declare
  the new installed-reader formats before publishing them.

- Reuse the actual recorded input commitment during conversational intake,
  keeping original source data immutable across custom provider callbacks.
  Preserve real model attribution and reject copied or fabricated ownership.

- Assign each configured project one saved identity instead of deriving it from
  its filesystem path. Preserve existing planning data and prepare the same
  identity before terminal, daemon and embedded work services start. Readonly
  project inspection leaves an unregistered project untouched.

- Reuse accepted knowledge nodes from actual source and subject revisions,
  including after restart, without repeatedly hashing complete evidence. Changes
  made during review invalidate the result. Preserve older saved acceptances
  during migration and keep unsupported cache data untouched.

- Preserve native settlement replay with the exact original runner receipt and
  independently checked adjacent ledger events. Reuse recorded decision input
  commitments for verified criteria instead of hashing navigation references,
  complete checkpoints and artifact bytes again. Keep older receipts readable
  and require the new installed-reader capability before publication.

- Reuse the complete-answer commitment for scoped factual reviews instead of
  hashing every passage. Saved reviews still bind exact ranges to independently
  recorded questions; older passage receipts remain readable. New checkpoint
  writes require the installed scope-reader capability.

- Persist opaque native execution and CI-successor identities once instead of
  recomputing descriptive hashes during live checks. Preserve original paired
  owner, scope, receipt, replay and cancellation bindings; existing records
  remain readable. New formats establish their installed-reader capability
  before publication. Capture CI repair evidence before waiting, and drain
  pending repairs during host shutdown.

- Give fresh explicit work submissions an opaque source identity. Concurrent
  retries and restarts adopt the exact original request receipt, preserving
  source text, ordered criteria and old submission identities. New source
  writes require their installed-reader capability before ledger publication.

- Replace repeated native conversational-intake identity and transcript hashing
  with opaque labels and exact original-source comparisons. Saved source and
  requirement-range commitments still bind replay; existing saved identities
  remain readable. New capture and contract-context writes establish their
  installed-reader floor before publication, and unsupported future captures
  are preserved and refused.

- Inbox scoring and custom label interpretation follow the authorized configured
  decision model and its fallbacks. Saved receipts identify the requested model,
  answering target and resolved model; unavailable results invent no model.
  Existing receipts remain readable, and inbox privacy permissions still apply.

- Publish reader metadata for the actual native TUI and Agent build cohorts,
  preserve it through CI archives, and install it beside each executable. Saved
  reader requirements reject unsupported historical terminals before attempting
  their unknown CLI commands.

- Include the daemon's required macOS SQLite library and producer metadata in
  suite release assets and installation. Stage native libraries in their
  destination directory before renaming them, refuse aliased library parents,
  and preserve unrelated library siblings during uninstall.

- Use the same owned atomic writer for settings and other saved stores, while
  retaining native mutation effect tracking and exact requested permissions.
  Publication observers cannot silently replace the bytes being confirmed.

- Preserve existing artifact content and metadata when creation collides or a
  producer fails. New artifacts use full opaque UUIDs; imported metadata cannot
  direct expiration or deletion at unrelated sibling files.

- Create atomic temporary files exclusively and keep cleanup bound to the
  original file and directory. Preserve uncertain published writes, leave live
  writers' temporary files alone, and reject JSON inputs that serialize to no
  value before replacing a saved store.

- Preserve newer contract checkpoints at their original paths and refuse to
  overwrite them with an older format. Reuse the original file observation for
  unchanged version checks instead of reparsing the checkpoint repeatedly.

- Accept a trailing slash on Clef and Clef-flash run endpoints. Refuse malformed
  truncation metadata and continue to the next configured decision model with
  the complete original input.

- Keep durable configuration revisions as persisted opaque identities with
  exact original file and effective-setting observations. Fresh public policy
  snapshots and unchanged gateway catalogs no longer need content hashes.
  Existing saved bindings remain readable; a real settings mutation advances its
  owner before adopting the new format. New policy records declare their reader
  requirements before publication.

- Keep each trigger bound to its originally approved command, arguments and
  directory across saved grant edits and restart. New grants use independent
  action snapshots and revisions; earlier saved grants remain readable.

- Detect local gate-source changes through the running check's original file
  observations instead of repeatedly reading and hashing the entire tree.
  Saved check receipts still require fresh execution after restart.

- Refuse malformed approval time windows and backwards host clocks. Preserve
  damaged persisted approval evidence and ask the operator to check the clock
  and obtain a fresh approval.

- Preserve planning source IDs across updates and reopen while assigning fresh
  sources opaque IDs. Find earlier sources by their saved metadata, reject
  duplicate artifact identities, and retain original row revisions during the
  knowledge schema12 migration. Older writers refuse this schema; use a current
  suite build or restore its matching pre-migration snapshot when rolling back.

- Preserve each decision fallback's own protocol and model aliases while editing
  it. Resolve reasoning effort against the selected provider and exact model,
  including Sol `xhigh` and `max` in category routes. Refuse stale terminal route
  edits and show the correct routing context limits and settings controls.

- Stop returning retained delegated messages after owner revocation,
  cancellation, expiry or workspace retirement. Keep saved review metadata
  readable without reviving original message authority, and declare its reader
  requirement before saving the explicit owner binding.

- Replace repeated local record, generated-page and retained native-artifact
  hashes with exact comparisons against their existing originals. Give fresh
  native actions their own incarnation instead of hashing the same evidence
  again. Remove an unused historical downloader; retain release manifest pins.

- Resume eligible pre-submit payment windows under their original operation
  lease, issued pairing grant, unchanged payment settings and independently
  restored native browser/page/controls. Preserve the original held funds and
  exact selected quote. Changed terms or window type void earlier answers;
  parsed IDs and saved facts alone authorize no effects. Wait for host readiness
  without blocking payment-handler registration.

- Retain the actual Telegram polling cursor and local receiving lease through
  provider calls, archive dispatch and shutdown. A competing local receiver
  waits; another writer's cursor never becomes this session's progress. Repeated
  stop/start also drains retiring setup and receive work before queue handover.
  Before sending a native payment notice, persist its original account-bound
  receive selector and link it to each acknowledged receipt in the encrypted
  request. Declare cursor, selector and completed-coverage reader formats before
  publication, including when retaining imported request history.

- Archive authorized original Telegram replies before confirming their update
  IDs. Preserve first receipt time on redelivery, distinct edit timestamps and
  separate window histories. Stop receiving when archival fails. Restart uses
  the same real poller to drain up to 64 completed requests or 30 seconds; only
  an empty request started through the required cutoff, after dispatch and
  persistence, establishes observed queue quiet. Saved reply lists, account IDs
  and backfill flags do not establish absence.

- Keep covered original payment deadlines and acknowledged notices, including
  still-open windows. Honor original objections under the restored authority;
  original positive replies require complete receive coverage for all required
  recipients. Covered expired silence retains its original approval/veto rule
  and cannot become approval through a later interpretation. Re-notify only
  uncovered actual bot/chat/topic recipients with new acknowledged deliveries;
  their new window cannot inherit an old recipient's positive answer. Preserve
  each retained recipient's original cutoff instead of extending it globally.

- Refuse unconfirmed reception after observed competing consumers, webhook
  transitions, cursor replacement/advance, scoped processing gaps, backwards
  clocks or a receive gap reaching Telegram's at-most-24-hour retention.
  Continuously received longer windows retain their archive and coverage;
  notice age alone does not discard them. Native custody assumes exclusive
  use of that bot token: Telegram cannot retrospectively audit a different
  consumer that drained updates during downtime and then stopped. Webhook
  identity supplies no durable polling coverage. Expired operator views and
  unavailable decision models cannot turn an unresolved reply into silence.
  Without a decision model, this retains potential replies without suppressing ordinary chat.

- Retain the exact Telegram account before sending and through reply/expiry
  checks. Missing, pending, retired or replaced sources cannot acquire silence
  authority from a receipt. Startup can wait for the first real ingress session;
  cancellation removes that wait and a later replacement cannot take it over.
  Paired operator answers remain available before expiry. Drain account reads,
  archive writes and native receive work during shutdown.

- Follow the repository rename to `mgd34msu/goodvibes` in install/uninstall
  downloads, native acquisition, updates, release tooling, workflow action
  references and package/documentation links. Migrate the exact previous
  monorepo update feed to its new address while retaining update preferences.

- Retain the actual delivered payment-window quote and journal record inside
  the original encrypted request before arming its answer reception, including
  after repricing. Refresh selected native browser controls, preserve original
  intent/authority/evidence, and declare the checkpoint reader format before
  publication. Missing or failed storage stops the waiting checkout before
  submission; the original archive and receive selectors remain bound to that
  checkpoint's actual receipt and per-recipient cutoff.

- Compare native-daemon smoke payloads directly against private baseline copies
  instead of hashing each local file before and after execution. Keep comparison
  memory bounded and report relative paths/byte counts in the version 2 local
  proof. Independently pinned published-download checksum verification remains.

- Add explicit previous-cursor migration through WebUI Settings → Surfaces and
  the shared TUI/Agent `/channels telegram-cursor` picker. Verify the selected
  bot, retain the original offset/time and exact file preparation, consume one
  confirmation, and restart polling. Changed files/credentials, expired previews
  and retired owners cannot adopt an earlier preparation. No automatic write retry.

- Preserve damaged/unbound Telegram cursors and stop polling rather than
  discarding history with a negative offset. Retain separate cursors per bot,
  serialize refreshed writes, and stop before confirming an unpersisted offset.
  Native writes declare the account-cursor reader format before publication.
  Explicit administrative offset advances invalidate prior payment receive
  spans rather than claiming native archive dispatch.

- Restore the retained exact browser debugger, native target/context and
  document-loader graph, including the Node-host fallback. Reconstruct selected
  control identities with a fresh snapshot binding on each checkout-driver
  action; same-ref replacement snapshots cannot be adopted. Encrypted recovery
  facts retain frame selectors and identity metadata, excluding entered values.
  JSON cannot mint native snapshot provenance. Concurrent snapshots have distinct
  IDs, and failed attachments retire without closing the owner's browser.
  Admission and shutdown drain the original browser/Node-host protocol reads.

- Attribute optional calibration reports to the Git revision and local file
  versions instead of hashing every source file and the complete digest list.
  Version 2 source observations detect edits, replacements, additions and
  deletions without copying source contents into the report.

- Bind native purchase replies to the acknowledged bot account, chat, topic and
  notice reference. Reuse the original verified polling owner; wrong/stale
  sources do no model work. Account verification stays inside reply drainage,
  and missing source evidence cannot expire as approval by silence. A consumed
  Telegram reply receives an acknowledgement rather than a policy error.
  Native webhook registration now supplies its own private, retired-on-stop
  credential and verified original bot session through the actual HTTP route.
  Failed or late registration cannot mint proof; ordinary shared-secret ingress
  cannot borrow a polling capability or establish retrospective receive coverage.

- Retain a real, original-owner-issued payment continuation with protected
  checkout facts. Bind it losslessly to the existing operation ID, retire it
  before known-safe cleanup, and drain delayed retirement through shutdown.
  A stop retires future authority without deleting unknown-submit evidence.
  Resumed pre-submit windows still require the original native grant and
  independently restored page and receive custody described above.

- Issue native continuation custody IDs instead of hashing directory and token
  state for every check. Compare the recorded owner ancestry and credential
  incarnation directly. Existing v1 grants retain a cached read-only verifier;
  original lineage, scope, revocation and single-successor checks remain.

- Save the original native checkout request and source evidence in a separate
  encrypted store before acknowledging admission. Own and drain preparation
  through cancellation, retain the original storage callbacks, and clean up
  settled requests while keeping uncertain/unverified submission evidence.
  Saved facts confer no execution authority; native restoration independently
  reacquires the original page, paired grant and receiving capabilities.

- Reuse one immutable gateway scope snapshot while registrations are unchanged.
  Fresh snapshots use the actual policy owner's revision or an opaque identity,
  without hashing the catalog. Registration changes invalidate it after the
  durable revocation precondition; reentrant reads cannot publish mixed scope
  state. Earlier saved continuations retain their original verification recipe.

- Retain each checkout's original untrusted-source evidence before detached
  preflight. Later owner turns cannot erase taint, replace incomplete evidence
  or contaminate an originally clean request. Keep the same evidence through
  approval waits and repricing while checking live authority separately.
- Explain invalid or exceeded request-specific purchase maximums in both browser
  and terminal operation status, including denied, expired and undeliverable
  approvals.

- Retain the exact purchase-window notice and Telegram's actual acknowledged
  chat/message/thread identities in checkout evidence. Notification delivery can
  return this receipt without sending twice; existing string-result callers keep
  their response IDs. Receipts select the exact original notice during native
  continuation; they do not independently grant receiving or spending authority.

- Enforce the owner's request-specific maximum against the complete payable
  total, including tax, fees and delivery. Exceeding it requires explicit
  approval even with available daily budget; silence or an undeliverable notice
  cannot raise it. Repricing retains the original maximum. Approval notices
  distinguish this limit from daily budgets, ceilings and merchant recourse,
  and completed purchase receipts retain the original optional maximum.

- Keep navigation, history traversal, snapshots, text reads, waits and new-tab
  navigation in the original page's shutdown drain. Refuse late results before
  publishing page content or replacing snapshot references after session closure.
- Bind browser actions and extraction to the original page's cancellation and
  drain lifetime. Preserve unknown-click classification if the page retires
  after dispatch. Capture screenshots to a private buffer, including through
  the Node helper, and check live card protection again before writing the image.
- Retain the original snapshot reader before DOM access and carry page
  cancellation through card-field classification. Stop further field readings
  after retirement instead of adopting a later installed provider.

- Check the complete current checkout against the exact notified quote before
  card entry and again before submission. Retain that observation through the
  final click boundary. A verified replacement price voids the earlier answer
  and reservation, then receives a new budget decision, notice and window ID.
  Read exact current source numerals, including collapsed delivery options;
  refuse unestablished replacements and never retry uncertain submits. Custom
  adapters can implement `readCurrentQuote` for this path. Count split cart rows
  together and require the exact owner-requested quantity. Refuse subtotal and
  delivery arithmetic that cannot preserve exact integer minor units.

- Retain the original gateway credential, principal, scope ceiling and catalog
  owner independently of a request's mutable fields or payload. Replacing a
  handler or authentication owner retires that authorization. Native execution
  authority cannot follow a replacement pairing store over the same token file.

- Wire the real purchase ledger into interrupted-submission recovery. Keep
  unverified submissions distinct from verified purchases. Damaged, unsupported
  or missing-after-observation accounting refuses instead of returning empty
  history or being overwritten by a later purchase. Serialize append writers,
  retain the original receipt through lock waits, and recheck ledger availability
  before card entry and through the actual submit actuator's ownership guard.

- Keep Copilot sessions under the actual provider's observed credential owner.
  Concurrent discovery/chat share one exchange; account changes retire old
  sessions, transport metadata and pending publication. Retry admission retains
  the original host guard. Retire the earlier disk token cache and its source
  digest; provider startup now exchanges a fresh session with GitHub.

- Run checkout recovery through the daemon's actual payment registration before
  attaching handlers, including when the browser has not been created. Share
  the registry with subsequent checkout calls. Payment close now retires and
  drains preflight, browser, recovery and reply work before replacement. Recovery
  timeouts report failure while retaining ownership of the underlying I/O.
  Pass per-invocation gate facts directly instead of using a shared mutable cell.

- Resolve Git placement asynchronously for every contract start path, including
  compatibility APIs. Platform starts now return promises; await them before reading
  the contract. Carry cancellation through preparation and AgentManager ownership,
  and retain approved draft identity while concurrent launch or edit is pending.

- Resolve indexed native contract IDs directly against their original durable
  receipt, so unrelated damaged records do not block that recovery. Reserve
  reverse identities exclusively before admission and keep missing or damaged
  target authority fenced. Older unindexed metadata retains conservative checks.

- Preserve damaged or unsupported checkout journals instead of discarding pending
  purchases. Validate stored recovery identities, phases and amounts, refuse stale
  file owners, and report failed removals while retaining the purchase page.
- Keep payment-page redaction through successful submissions and URL changes,
  including same-document navigation. Retire it only after page/browser closure.

- Retain original checkout inputs and current transport/payment/page ownership
  through asynchronous readings and execution. Stop new parallel readings on
  failure, drain admitted siblings, release known pre-submit holds and preserve
  uncertain submits. Finish accounting for observed completed charges after
  caller cancellation. Keep card redaction bound to exact session/page identities
  until the page owner clears the material.
- Pass merchant additions, exclusions and seller thresholds from live settings
  into the actual checkout service.

- Keep checkout-owned budget reservations across expiry, day rollover and restart
  until explicit settlement. Preserve damaged accounting and disable payment
  budget operations instead of reopening empty pools. Upgrade existing holds
  conservatively into budget schema 2.

- Share terminal selection queues and cancel active/queued picker owners on exit.
  Expose purchase-window notices and explicit approve/deny/cancel through
  `/payments pending` in TUI and Agent, retaining the displayed paired host and
  window reference across the choice.

- Keep selected-item descriptions above continuous option lists in the shared
  terminal UI used by TUI and Agent, including settings, generic pickers,
  slash-command completion, profiles, agent choices and reasoning effort.
  Include each selected setting's description once in both terminal products.
- Keep option positions and mouse targets stable as selection changes. Preserve
  long-help paging, inline editing, category-rail focus and confirmation prompts.

- Wire decision provider/model, policy, permission, fallback and router controls
  into both terminals, with provider/model and structured fallback editors in WebUI.
- Keep terminal settings pickers usable after cancellation. Nested provider,
  model, endpoint and credential choices retain their callbacks and save the
  selected configuration instead of leaving later pickers waiting indefinitely.
- Preserve schema-2 catalog reasoning capabilities, including GPT-6.1 Sol xhigh
  and max, and retain stored effort preferences across model switches.
- Route configuration diagnostics, including refused live reloads, through the
  terminal output guard. The boot-exit owner reports fatal startup failures
  separately. Remove duplicate effort-remap messages after model changes.
- Reject repeated claims of live autonomous action receipts and retain the
  decision and claim in the append-only audit history.
- Redact private draft message bodies with a fixed marker and remove their
  deterministic display digests without decrypting or rewriting stored bodies.
- Verify plugin publisher signatures with Ed25519 over the complete manifest,
  including entry points and hooks. Previous HMAC grants require re-verification.
- Retain existing code-index embeddings during the schema upgrade while removing
  per-chunk content and identity hashes. Use the captured source revision for
  indexes owned by a single run.
- Compare retained native request, reference and review values directly, remove
  unused diagnostic digests, and issue native span and work-plan identities.
- Preserve native feedback provenance across compaction, undo/redo, cancellation
  and message cleanup. Bound private observation aliases and recheck changed
  worker evidence even when its reported summary is unchanged.
- Report configured decision-provider access failures and exhausted fallback
  chains accurately without directing other providers' users to Jev billing.
- Recover held drafts and final findings using branch-bound original message
  records, reuse unchanged originals, and prevent stale diagnostic cleanup from
  clearing newer work. Private observation values are not written to the journal.

- Share terminal pairing response decoding and authority checks in the platform;
  compare retained pairing state directly before confirmation and dispatch.
- Bind browser code and speech readings to canonical message revisions and
  refresh history after a stream reconnect, including error-state reconnects.

- Persist cron staggering phases for automation jobs and knowledge schedules,
  preserve pending due times during migration, and share concurrent load migration.

- Compare complete owned SQL values in expected-readset fallbacks and compare
  live activation/compensation evidence directly. Metadata insertion order does
  not require a new reading for otherwise unchanged knowledge content.

### Platform API changes

- Automated checkout adapters must implement `CheckoutPageDriver.verifyTerms`;
  fill-only adapters may omit it. The browser seam supplies the current-page
  implementation. `BrowserActionLifetime.beforeDispatch` is a host-only final
  asynchronous guard, invoked by the click actuator before native dispatch.

- `getNextAutomationOccurrence` reads an optional persisted `staggerPhase` from
  cron schedules; it no longer takes a job-ID argument. Use
  `ensureAutomationCronPhase` before persisting a new schedule and
  `resolveAutomationCronOffsetMs` for phase-based offset calculation. Native stores
  adopt phases automatically. The job-ID hashing helper is removed.
- Browser code-language and speech-seam requests use battery wire version 2 and
  `contentRevision` from canonical chat history instead of `contentDigest`. Other
  browser batteries retain wire version 1. Chat history exposes owner-issued
  revisions, reissued on reload or replacement; they are not authorization grants.
- Code chunks expose `fileRevision` in place of `fileHash` and no longer expose
  `contentHash`; index file lookup uses `getFileRevision`.
- Remove the unused `autonomousRevision` helper and review-inventory digest
  fields. Native execution ownership and persisted source checks remain separate
  from display and bookkeeping identifiers.
- Verification source IDs are opaque. `readKind` identifies native receipt,
  ledger and citation projections locally. Session verification journals retain
  explicit message-provenance records; resume this format with 3.1.2 or newer.
- Remove the generic `verificationHash` helper. Temporary diagnosis candidates
  live only within the current verification case; final findings and held drafts
  remain persisted and require fresh decision-model checks after recovery.

## [3.1.1] - 2026-11-07

### Fixed

- Install prebuilt, checksum-verified binaries and supporting files from one
  monorepo release. Restore command paths, upgrade/restart handling, PATH setup
  and uninstall. The curl installer requires no source checkout or compiler.
- Include all four products, browser drivers, native addons and required Linux
  runtime companions in release downloads for Linux/macOS x64/arm64.
- Enable standalone compiled TUI and Agent update paths against the monorepo
  release feed, preserving their runtime companions on update and rollback.
- Install the daemon's verified native receipt and enable its normal automatic
  update ownership. Refresh installer-owned WebUI bundles after daemon updates.
- Recognize terminal launch-update settings in the shared configuration schema,
  honoring their values without unknown-setting decision-model requests.

## [3.1.0] - 2026-11-06

Qualification and delivery evidence is recorded in the
[release acceptance report](https://github.com/mgd34msu/goodvibes/blob/v3.1.0/docs/releases/3.1.0-qualification.md).
Native publication requires successful CI on the exact tagged commit and
verification of its published artifacts.

### Added

- Persisted decision-model policies **Decision Model Only**, **Hybrid** and
  **No Decision Model**, independent of execution permission mode. Without a decision model, this supports
  ordinary conversation, tools, edits, commands, final answers and session recovery
  without decision-model requests; the Decision Router uses General directly.
- Native Classic knowledge ingestion/search, explicit review and links, structural
  planning, diagnostics, credential masking, speech, support export and catalog browsing.
  Results identify their basis and do not claim independent semantic verification.
- Explicit Classic limits for inherently semantic capabilities, including autonomous
  contract execution, semantic knowledge verification, automated checkout interpretation
  and semantic recommendations or quality grading.

### Changed

- Hybrid continues only after actual decision-chain availability exhaustion,
  preserving completed work and history without replaying effects. Refusal,
  malformed responses, privacy rejection, cancellation and stale authority remain terminal.
- Without a decision model, this uses owner approval handling for `safe-jev` while retaining explicit YOLO,
  deterministic permissions, workspace/secret boundaries and independent spending rules.
- Local voice proof distinguishes native ordered-word matches from semantic verdicts;
  persisted diagnostics retain that basis. Native build smoke remains available while
  extra diagnostic output reports an explicit semantic-assessment limit.
- Align all workspace and runtime release identities at 3.1.0; keep protocol and storage
  schema identities independent and retain the existing v3.0.0 tag.

See the [release guide](https://github.com/mgd34msu/goodvibes/blob/v3.1.0/docs/releases/3.1.0.md)
for policy behavior, limits and qualification requirements.

## [3.0.0] - 2026-11-06

### Changed

- Unify Judgment, Engine, Daemon, TUI, Agent and WebUI at version 3.0.0 under
  the `@goodvibes-jev` namespace and one root lockfile. Protocol and persisted
  schema versions remain independent.
- Support Jev, Clef, Clef-flash, DiffusionGemma Jev, Kev-9B and Laya through
  model-neutral protocol adapters with explicit endpoint, authentication,
  complete-input and capability contracts.
- Try configured hosted/local decision targets with finite deadlines and
  dispatch-aware lineage. A valid refusal is final. Exhaustion halts the
  operation and explains how to check keys, endpoints and local model services.
- Add the opt-in Decision Router provider with ten built-in categories, custom
  categories, per-category provider/model/effort and General fallback. Bound the
  routing preview separately from answering context and the saved transcript;
  pin each answer route through streaming and tool execution.
- Consolidate terminal input, rendering, commands, onboarding, notifications,
  native ledgers and lifecycle behavior into the engine platform and existing
  terminal-shell. Keep product authority, isolated data roots and presentation
  in explicit adapters.
- Add deterministic operation budgets for logical judgments, target attempts
  and actual wire dispatches. Live calibration remains optional.

### Fixed

- Reject prototype traversal, accessor reads and object coercion in trigger
  conditions. Share owned late-rejection draining while preserving cancellation,
  meaningful failures and cleanup.
- Preserve append-only decision audit notes, migrate retained schema 2/3 notes
  to schema 4, and require a cancellation owner for real decision calls.
- Raise new password hashes to scrypt N=131072 with an explicit memory budget;
  verify legacy hashes and upgrade weaker hashes after successful login.
- Preserve hosted intake journal policy, exact source/continuation identities,
  unknown-outcome recovery and one-shot dispatch through compiled products.
- Resolve published terminal declarations and runtime imports through shipped
  platform exports. Withhold service-log text when redaction is unavailable and
  honor declared workspace package managers without product-local lockfiles.

See the [release guide](https://github.com/mgd34msu/goodvibes/blob/v3.0.0/docs/releases/3.0.0.md)
for configuration and qualification boundaries. Native release assets are admitted
from the exact green CI build and published with checksums. npm publication is a
separate repository opt-in.

## [Unreleased]

### Added

- `serveAcpAgent` takes an optional second argument, `AcpStdio` (`{ input, output }` byte streams), to serve over streams other than the process's stdin/stdout.

## [3.0.0-dev.0] - 2026-11-05

### Changed

- Support independently configured decision model backends, including Cloudflare
  Clef and Laya protocol adapters, complete-input limits and explicit aliases.
- Exhaust decision targets with finite deadlines, independent rate-limit cooldowns
  and a user-facing halt diagnostic. Preserve cancellation and semantic refusals.
- Stop completion and contract consumers from restarting exhausted decision
  chains; retain stale-evidence rebuilding and halt tool batches before further
  effects when a decision service fails.

- Use one development version for every product, foundation and engine package,
  including compiled fallbacks and platform package descriptors.
- Replace retired package names with monorepo subpaths and remove the obsolete
  Agent lockfile; install dependencies from the repository root.

### Fixed

- Reject prototype paths, accessors and object coercion in workflow trigger
  conditions while preserving own primitive and array data lookups.

- Preserve ordered decision audit notes instead of overwriting prior readings,
  actions and truth. Migrate retained schema 2/3 notes to append-only schema 4
  while keeping latest-note helpers compatible.
- Require an explicit request or port cancellation owner for real judgment
  calls, including those with per-attempt timeouts. CLI owners cancel on SIGINT
  and SIGTERM; live calibration remains optional.
- Hash new local passwords with scrypt N=131072, r=8, p=1 and an explicit memory
  budget. Preserve legacy verification and upgrade weaker hashes after successful
  login without lowering stronger stored parameters.

## [2.0.25] - 2026-11-05

### Added

- Share `safe-owner`, `safe-jev`, and `yolo` execution modes across foreground,
  background, hosted and channel work, with session-owner binding and fresh
  authority after mode changes. Keep the non-executing `plan` posture separate.
- Report Agent and TUI session activity, native hooks, owner waits and resume
  identity to the owning Herdr pane through the shared terminal-shell reporter.
- Bind contract completion to immutable judgment inputs, recorded gate receipts
  and coverage of the original obligations, including obligations added during
  execution.

### Changed

- Select and attribute independent questions in shared judgment requests while
  preserving decision identity and evidence for each reading.
- Refresh setup, pairing, contract-runner and completion-verification guides and
  generated operator contracts for the current monorepo interfaces.

### Fixed

- Verify every CI job through smaller paginated API responses, including jobs
  beyond the first page, when GitHub times out on large responses after reruns.
- Encode newly generated answer-gap identifiers without digits so random UUID
  suffixes cannot trigger payment-card screening during queued refinement.
- Keep compacted Agent catalog descriptions separate from shared SDK definitions
  so one conversation cannot rewrite another conversation's tool metadata.
- Seed new hosted conversations from the configured execution mode while intake
  is pending. Retained captured commands keep host mode revocation checks after
  the initiating tool returns, without retaining its expired tool proof.
- Validate and repair every embedded parser grammar during native builds,
  including JSON, with one bounded retry.
- Accept canonical execution modes in approval responses, publish session mode
  changes in the declared event contract, and remove the retired Auto-approve
  setting from the Agent onboarding actions.
- Retain the provenance of remembered owner approvals after safety checks, and
  show the payment CVV tradeoff warning before the scrollable setting details.
- Preserve settings schema identity during prepared edits and catalog reads, and
  settle pending permission changes before capturing an invocation's execution
  mode so valid first actions are not rejected as stale.
- Verify recorded original-obligation coverage during native settlement alongside
  the existing deliverable and final-answer checks.
- Retain completed calibration evidence when later fixtures fail, including
  partial reports rather than discarding successful readings.
- Check completion against the owner's original request and current execution
  evidence. Bound permanently unsettled observation audits as disclosed
  limitations, localize counterevidence to its requirement, and break repeated
  equivalent-draft repair loops without treating uncertainty as acceptance.
- Bind project reviews to the native file inventory and preserve captured API
  inspection progress across policy-denied files. Report reads as failed when
  every requested file fails.
- Preserve independent worker acceptance requirements and current plan and peer
  receipts when delegated work resumes.
- Align TUI payment snapshots with spending guardrails and refresh stored
  permission-setting classification metadata.
- Keep completion bells out of piped JSON output, retain current execution
  evidence, and support contained Go toolchains.

- Honor the existing auto-approve mode for reads, file searches, and repository maps outside the project directory, including symlink targets. Apply mode changes to subsequent calls without restarting.

### Migration

- Existing saved execution-mode aliases normalize at configuration boundaries.
  Select the desired current mode in settings; changing modes invalidates pending
  authority. Payment budgets, merchant rules and approval/veto rules remain
  separate from execution modes.
- Engine, Judgment and Daemon share version `2.0.25`. Agent and TUI retain their
  independent product versions; their native assets belong to this workspace
  release through the verified source commit and CI artifact receipts.

## [2.0.24] - 2026-10-23

### Fixed

- Preserve exact native Knowledge identities and generated projection URIs when their digests resemble card numbers, retaining complete checks on ordinary content and replaced records.

- Apply restored model settings after temporary runtime selections, including intervening configuration writes between model reads.

- Release borrowed model-setting subscriptions when runtime startup fails or the runtime shuts down.

- Update Zod to 4.6.6 to address constrained-collection memory exhaustion (GHSA-mrhx-c7xc-m3w5).

- Recover bounded private SQLite allocation collisions without treating a healthy persisted database as corrupt.

- Cancel and drain Home Graph ingest enrichment before foreground publication, reset, or shutdown, retaining pending work for later enrichment.

- Preserve compiler output and termination diagnostics when native builds fail. Check consumer API compatibility without pinning private implementation fields.

- Keep amendment and repair planners in the host's checked proposal path,
  reject circular or inseparable derived unit criteria before execution, and
  explain that the host invokes acceptance automatically. Retain held review
  candidates and read observations for fresh checks after restart, preserving
  completed work without restoring an approval. Keep held drafts out of the
  main transcript and route three checks without progress into recovery.

- Give unit checks the current contract's actual plan-validation records, so
  workers need not repeat host-owned planning or invent a prior approval.
  Retain returned reference inputs and cited source text alongside read scope,
  and judge the work and its evidence together rather than the worker's prose alone.

- Include actual returned source ranges in contract acceptance and quality
  evidence for read-only reviews. Requested ranges and file totals cannot stand
  in for returned contents, and read scope does not establish review quality.

- Retry temporary provider response failures with the current agent conversation
  intact, and honor Jev's service-failure reading before cancelling a contract.
  Restore a resumed contract's original owner identity and completion events.

- Judge plan coverage across all criteria instead of requiring duplicate quotes,
  and recognize source-read receipts and native decision records as valid ways
  to check process requirements.

- Use the intact original instructions when a bounded requirement rewrite stays
  unsettled. Continue checking the actual work and exact final answer with Jev;
  automatic host validation never requires a separate verifier or prior approval.

- Keep numeric identities intact at verification source boundaries so splitting
  admitted evidence cannot manufacture a false payment-card refusal.

- Retain shared assignment context and evidence constraints in delegation checks
  and contract planning instead of judging an incomplete task string.

- Follow the resumed surface session identity for completion journals, runtime
  events and compaction ownership instead of retaining a temporary startup ID.

- Preserve private completion findings across restarts and contract planning.
  Revalidate repair plans before execution, retain completed work and update the
  existing artifact instead of starting another full review.

- Name immediate citation IDs and return concrete proposal validation errors to
  private evidence writers. If a summary tree cannot shrink, cancel that phase
  and retrieve audited originals instead of repeatedly generating summaries.

- Resume private completion retrieval from its last retrieved source page after
  checker failures. Preserve completed requirement checks under the exact source,
  draft and authority, and cancel and drain sibling verification work before retry.

- Forward each private review draft through captured execution settlement to the
  contract checker, so it can reject incomplete output and accept the repaired
  answer instead of repeatedly judging an empty report.

- Verify large completion evidence through source-backed requirement, evidence,
  integration and publication checks. Preserve admitted originals through compaction
  and resume, retrieve primary evidence when a reading is unclear, and reuse
  unchanged evidence only under the current Jev authority. Keep evidence repairs
  private, resolve broad uncertainty with smaller checks, and partition rejected
  frames instead of asking the working model to repeat its task. Retain exact
  source and answer fences without repeatedly serializing the entire history.
  Return concrete work repairs before publication checks, close findings from
  newly observed recovery, and retain settled checks for the identical draft
  while retrieving additional original receipts. Reopen confirmed contradictions
  and check compound claims in exact answer ranges.

- Bound completion evidence to Jev's context budget without clipping user
  instructions or the proposed final answer. Recover checker protocol failures
  using the held draft instead of sending the model into repeated review and
  artifact verification. Keep grounded finding localization within the budget
  and distinguish review findings from requests to fix the reviewed application.

- Keep dependency and runtime validation inside the existing captured-input
  batch, avoiding full receipt serialization for every dependency entry while
  preserving fresh permission, file identity and revocation checks. Retain an
  installed release while a running terminal or agent still uses its runtime.
  Pin launcher runtime paths to the physical release so moving the update link
  cannot change an active process's admitted Node runtime.

- Review response drafts before publication. Give rejected answers a numbered,
  grounded fix list with explicit resolution conditions; keep drafts and review
  feedback private, and close resolved findings without requiring repeated
  rewrites. Preserve full contract review answers instead of replacing them
  with bookkeeping summaries, judge the delivered text, and permit requested
  review artifacts while preserving restrictions on production edits.

- Recover completion validation instead of retrying local privacy refusals and
  permanent service errors as outages. Project card-shaped observation numbers
  to explicit unavailable references while keeping original requests, final
  drafts and execution receipts bound to their exact sources. Show completion
  checking and Jev reconnection separately from model thinking.

- Keep the original turn active across delegation and contract failures. Require
  held batches to be repaired and revalidated, validate host-owned planner
  proposals through contract plan checks, and retry failed planning attempts.
  Route background results and failures through the ordinary tool-capable
  completion gate. Hold rejected finals without a hidden retry cutoff, wait for
  unavailable checkers, and remove unchecked plan spawns after final validation.

- Check ordinary main and standalone-agent final responses with Jev before
  reporting completion. Return unfinished work, unsupported claims, false
  blockers and unnecessary approval requests to the model with a correction.
  Check delegated scope and synthesis, relevant verification and preserved
  success criteria; run independent completion batteries concurrently.
  Preserve active obligations and exact targets through compaction, retaining
  the original conversation when the final fallback still fails its checks.

- Interpret ambiguous Google grant/API failures and 2-Step Verification pages
  with Jev, preserving exact protocol reasons and reusing structured diagnoses.
  Route implicit Agent audit intent through the protected catalog selector.
  Add debounced, batched semantic TUI command discovery with immediate literal
  results and cancellation of stale suggestions.

- Load model metadata directly from the models.dev GitHub repository, preserving
  inherited capabilities, canonical identities and provider-specific limits and
  prices. Resolve model identity, context budgets and chat capability locally.
  Group picker models from published families and consult endpoint metadata
  before output-cap and reasoning-family interpretations.
  Replace automatic log-field judgments with declared field roles and retain
  the previous catalog when a repository refresh fails.

- MCP dispatch now resolves confidently coherent risk-policy asks through canonical autonomous Jev admission, binds destination and server-policy evidence through final write, and exposes supported calls through the Agent facade with cancellation propagation.

- Replace knowledge repair failure keyword guessing with structural causes and a
  bounded typed judgment reading. Preserve confirmed timeout deferral, distinguish
  request timeouts from run-budget exhaustion, and keep unknown/unavailable
  readings from inventing a budget cause. Fence both disposition commits against
  concurrent task/gap/review changes and cancellation. Existing failed-gap cooldown
  is unchanged.

- Track invocation overrides and frontend defaults explicitly across reloads.
  Reconstruct deleted persisted keys from the remaining accepted layers, keep
  runtime inputs out of bulk saves, and retire invocation authority only when
  the corresponding explicit mutation publishes. Failed ordinary mutations
  preserve complete in-memory state; prepared writes retain truthful known
  partial/unknown receipts rather than claiming cross-tier disk rollback.
  Runtime inputs support read-only managers with strict no-write managed-lock
  admission. Provenance adds effectiveOrigin without changing persisted tiers.

- Retain the last complete configuration and tier ownership if any reload
  layer refuses, while preserving lifetime invalidation, permission-incarnation
  advancement, restrictive host-setting defaults, and successful-load behavior.

- Observe bounded service-manager handover outcomes before claiming success or
  exiting. Order reload before start enqueue, preserve completed update/rollback
  disk evidence on failure, and cancel/drain external shutdown races without
  repeating swaps. Enqueue acceptance does not assert replacement health; this
  repair does not activate host updates or change release defaults. Launchd
  restart-by-exit remains unacknowledged: desired configuration or a disk plist
  cannot prove loaded KeepAlive policy, so that path does not exit as success.

- Restore the explicit daemon host’s owned background provider-discovery scan
  after cached preload, preserving custom providers and selected models. Persist
  nonempty results under the selected home/surface and fence late application
  while draining accepted scan/persistence work before runtime disposal.

- Render WebUI session permission choices and current labels from the engine's
  browser-safe gate preset table. Keep custom presets read-only and retain the
  existing session-scoped get/set, pending, error and non-local-session behavior.

- Preserve original IMAP literal byte boundaries through legacy email reads,
  body-capability checks and folder discovery. Reuse shared byte framing and
  keep opaque payloads separate from protocol syntax and message identity.

- Apply the selected configuration's HTTPS trust to daemon status and update
  commands. Keep explicit fetch policy isolated across concurrent calls and
  existing global transport wrappers while retaining middleware guards and
  ordinary certificate verification.

- Render daemon startup pairing from the settled bundled WebUI listener and
  effective daemon token, only in an interactive terminal or an explicitly
  selected local pairing sink. Preserve explicit external WebUI origins,
  refuse unusable startup links, and honor local pair token/port overrides
  without persisting runtime settings or replacing the shared identity.

- Keep explicit hosted-session termination pending through admitted creation,
  restored composition, spine registration and shutdown parking. Prevent late
  idle persistence or creation/prompt publication, join repeated kill/shutdown,
  and refuse recursive same-session lifecycle waits without deadlock.

- Capture registered tool-input projections before conversation/progress
  publication, ordinary repair and autonomous admission, including unselected
  host alternatives. Add an owned framed-reference adapter over the name-only
  Jev reader, preserving citation positions and private exact originals through
  normal one-use admission. Free-prose research adoption remains unfinished.

- Own asynchronous hosted workspace-floor construction through shutdown: refuse
  late leases, drain pending factories and retired cleanup, and prevent recursive
  shutdown deadlocks. Recheck hosted-session admission after acquisition and
  retain one runtime across concurrent restored-session attachments.

- Publish newly created companion-token records atomically at owner-only mode,
  preserving complete previous records on pre-publication failures. Reject
  incomplete writes in both default and strict atomic-store modes.

- Add a protected, name-only research URL query-role reader with distinct
  original handles and query-role receipts. Preserve exact benign references or
  omit the complete declared URL, without sending URL values to either local
  model. Unbound prose and research-consumer adoption remain open.

- Restore standalone daemon send through the canonical channel router, with
  lazy daemon-tier credential ownership, explicit-repeat delivery, structural
  receipts and awaited transport completion. Resolve declared bridge and
  enterprise credential references, require Slack/Telegram acknowledgement,
  and withhold private parse/provider errors from selected send diagnostics.

- Keep delivery URL capabilities and private failures out of shared HTTP and
  channel-router diagnostics. Credential-owning transports select opaque URL
  logging, all query material is withheld, and webhook URLs and interaction
  tokens are no longer substituted for provider message IDs. Preserve actual
  requests and original private errors for existing retry decisions.

- Replace public knowledge search and task-packet token scores and record boosts
  with shared complete-candidate relevance and exact-span readings. Search now
  returns promises; synchronous packet retrieval APIs are retired in favor of
  awaited preparation with opaque, revocation-checked prompt handles. Preserve
  generic scopes, complete selected qualifications and honest packet budgets.
  Keep native protocol identities in typed local bindings while complete
  original and derived task meaning reaches guarded knowledge queries.

- Add explicitly selected daemon-local Telegram delegated intake with canonical
  private source binding, exact paired-owner approval commands, bounded source
  memory and metadata-only owner review receipts. Selected stale/restarted input
  remains held; ordinary Telegram, owner capture and business execution are unchanged.

- Compose an explicit single-account Slack daemon inbox with protected content
  previews, account-bound SQLite ownership, credential-rotation read guards and
  an owned bounded HTTP transport. Default all-provider and clustered serving
  remain open.

- Add an explicit protected local source owner and content-bearing inbox mapper prerequisite, with immutable original-span projection, typed Jev verification and awaited cancellation. Default provider composition and live privacy calibration remain open.

- Add an injected original-source binding and held/recovery prerequisite for
  inbound Agent continuation. Preserve external provenance, canonical broker
  identity and existing source lifetimes separately from scoped processing
  authority. Explicit held/unknown results never consume inputs. Production
  ingress remains on its legacy path pending trusted producer integration.

- Encode owner-generated native criteria references as canonical digests only
  after checking their exact durable work/source binding. Keep arbitrary
  references and original task content under the existing privacy guard.

- Bind native Agent hosted delivery to a server-selected settings owner and a
  durable source/dispatch claim. Cross-surface replays and continuations cannot
  switch namespaces. Retain native turn/tool frames in the existing bounded
  replay ring before the first observer, sharing event IDs across live readers.

- Wire the private daemon command executable and explicit-inbox serving launcher to the existing command adapters and signal-owned runtime host. Default inbox and native release packaging remain incomplete.

- Replace Home Graph answer-search token scores, source boosts, pruning and
  excerpt windows with protected complete-candidate judgment batches and exact
  source spans. Preserve large-corpus and foreground-repair behavior, keep
  rejected rows out of later graph expansion, and retain accepted support under
  smaller display limits. Result summaries retain shared readability and
  cancellation; reader caps and shared retry ownership are unchanged.

- Home Graph answer scoping now reads object/integration identity and result
  relevance through shared typed judgments instead of object/type point guesses.
  Keep unknown literal confidence at zero and bind scope results and post-answer
  device links to their original local records. Live calibration remains separate work.

- Install the authenticated WebUI command/error judgment runtime using the configured Jev route, actual host chat sources, bounded canonical error references, and revocation-safe dispatch, hashing, recording and attachment ownership.
- Add explicit shared legacy import submission, Jev reconsideration and exact-request recovery. Durable command identity precedes dispatch; live paired authority and workspace generations fence native admission. Historical completion remains reported and unverified, with legacy source records retained.

- Native Session Changes comments now preserve exact originals separately from
  host-verified complete selected hunks and checkpoint provenance, with live
  source-read scopes, immutable continuation binding and shared durable recovery.
  Only explicit legacy sessions use excerpt-prefixed steer/follow-up messages.

- Hosted-session contracts now preserve optional `originSurface` metadata in
  lifecycle responses and events, and declare the existing create input.
  Generated clients retain the literal native-ownership marker; real daemon
  response checks keep closed-record validation intact.

- Add source-bound continuation of native-owned hosted sessions, with immutable completed conversation context, exact original intake, durable FIFO dispatch and input-specific cancellation.

- WebUI native conversation admission now reaches the real hosted turn through
  identity-only paired routes, canonical broker inputs, genuine process-local
  permits and strict durable dispatch claims. Lost responses and process
  interruptions preserve no-replay fences; status and cancellation remain tied
  to the original source, with no additional approval gate or legacy fallback.

- Patch Git command/environment guards and transitive compression/source-map
  denial-of-service advisories. Git stays optional; checkpoint repositories
  retain their isolated routing and discovery ceiling without unsafe escapes.

- Terminal palette configuration now exposes the supported 13-choice enum and
  defaults to `goodvibes`. Existing `vaporwave` values retain their neon palette;
  recognized saved case/whitespace forms remain readable without ingestion
  rewriting the file. Explicit bulk saves use the resolved canonical name; new
  writes reject unsupported names. Palette ownership and light/dark
  mode are unchanged.

- Session context usage now carries the live model's known capacity and typed
  provenance. Unknown windows, percentages and remaining tokens stay nullable;
  accepted-input floors remain lower bounds. Hosted control bindings cannot
  borrow another runtime's context snapshot, and session maintenance/read-model
  warnings stay unknown-safe across model changes.

- Contract inspection schemas now preserve native source, recorded Jev decisions,
  semantic and transport waits, durable admission, captured input and completion
  report fields returned by the real runner. Generated clients retain receipt
  discriminants, and response validation enforces canonical dictionary, exclusion,
  uniqueness and Unicode-length constraints.

- Classify the exact native project-discovery and durable recovery wire operations without reviving retired automation pause/resume aliases or granting their verbs to other methods.

- Register shared autonomous disposition and refusal questions with calibration fixtures, while preserving dynamic host choices, caller-site attribution, authority checks and recorded decision lineage.

- Native deferral retains its authority/scope identity through live and restored waits; unit-failure reads honor owned cancellation and avoid shared memo reuse; unchanged quality uncertainty cannot reroll into success; native model routing receives full structural source requirements.
- Runtime notices carry producer-minted occurrence provenance through bus
  delivery, operator routing and persisted conversation messages. Replays can
  fold into the same history entry without collapsing later agent wakes or
  contract import/resume outcomes. Legacy identity-free notices stay visible.

- Remembered permission rules become live only after persistence succeeds.
  Failed writes leave the last committed rules unchanged, reject the calling
  operation, and cannot leak a grant into a later successful write. Concurrent
  additions and revocations retain call order; failed revocations remain
  visible and retryable rather than being reported as deleted.

- Home Graph answer-page refresh preserves owned generated-source provenance
  through response aliases without rewriting the original source. Snapshot
  sync also registers its freshly minted references, so card-shaped local
  hashes do not randomly block ordinary answers; untrusted URI and content
  privacy checks remain unchanged. Revalidate the entire restored-alias batch
  after quality evaluation so byte-identical ledger cache rebuilds cannot leave
  partial source or link writes. If an owned source changes after writing has
  begun, hold instead of falling back to upsert, preserve the newer correction,
  and stop subsequent stale steps without claiming earlier writes rolled back.

### Added

- Host-only typed inbox triage core with explicitly injected batched spam/urgency
  judgment, provenance-bound immutable evidence, and atomic SQLite history/latest
  receipts. Held or unavailable attempts suppress current labels; dry-run is
  write-free. Provider wiring and tagging remain explicit composition work.

- Public `registerContractRuntimeEvents` reuses canonical contract labels, operator lines, queued follow-ups and cohort completion in custom runtime bridges, without adding domain dispatch or agent timers.

- Composed native durable runner with schema-5 migration, exact source/binding validation, captured authority in initial/corrective planning and members, and construction-bound native planner/member tools using the shared recorded autonomous runtime.

- Native contract semantic ownership routes planning, evidence, correction and attempt selection through shared recorded Jev decisions and bound continuations, with persistent budgets, real-condition deferral and shared transport lifecycle; native owner-approval fallbacks are disabled.

- Optional immutable native contract source snapshots preserve complete original goals, ordered criteria and host revisions through planning, correction, persistence and final verification; generated plans cannot replace native roots.
- Native durable contract admission keyed by work, criteria revision and attempt, with atomic runner receipts/checkpoints, explicit freshly validated resume, current-authority fencing at executor/wake boundaries, and cross-process execution drainage ownership.

- Session-preserving `sessions.turns.cancel` with required expected execution identity, synchronous currentness fencing, idempotent request acceptance, honest stale/ended outcomes, typed public client contracts, and the existing operator write policy. Terminal events remain settlement authority.

### Changed

- Jev availability now retries in the shared judgment transport until recovery or
  caller/runtime cancellation, with capped jittered backoff and provider rate
  guidance. Finite retry counts and total judgment deadlines are removed;
  migrate to timing-only retry settings and owned cancellation signals.
- Browser, native and relay judgment waits retain authority rechecks and drain
  cancelled calls before closing their decision log. Retry progress is separate
  from a final reading; one logical call records one final result.

## [2.0.23] - 2026-08-23

### Fixed

- **An expired or revoked Google refresh token reads as an auth failure.**
  Calendar callers now receive CALENDAR_AUTH_FAILED with a 401 instead of
  CALENDAR_REQUEST_FAILED with a 400, mapped from the token manager's
  structured grant-invalid verdict, never from message text. Surfaces that
  render auth failures as a calm re-authorize prompt now do so here too.
- **The error envelope stops telling non-model callers to check their model
  id.** The bad_request and not_found fallback hints describe an LLM request
  and are now attached only to provider-attributed errors. A calendar 400
  keeps its own problem-and-fix wording.
- **A provider with any usable auth route reports configured.** The aggregate
  auth summary folds in its routes, so a healthy subscription sign-in no
  longer sits under a summary claiming the API key env var is missing; the
  detail names the winning route.
- **Catalog providers with no declared auth metadata gain real routes.** The
  conventional env name is derived from the provider id (abacusai reads
  ABACUSAI_API_KEY), so api-key and secret-ref credentials can actually
  register instead of hitting a dead-end "none" route.

### Added

- **A reasoning-effort surface on the model verbs.** models.list reports
  per-model reasoningOptions (the levels the model really offers and which
  source resolved them); models.current.set accepts an optional effort level
  validated against the severity ladder, persisted beside the model
  selection, cleared by an explicit null; models.current.get reports the
  persisted level. Turns already resolve the persisted level per model with
  snap-down semantics.

## [2.0.22] - 2026-08-22

### Fixed

- **A dead subscription login shows dead everywhere.** When the
  authorization server refuses a subscription grant (an answered 4xx on
  refresh), the stored record is stamped; the provider-health posture then
  reports the session as ended with a sign-in-again repair hint instead of
  deriving "healthy" from an expiry timestamp that no longer means anything,
  and later turns fail fast with the honest message instead of re-spending a
  refresh attempt per turn.
- **An ordinary token expiry never surfaces at all.** A near-expiry
  subscription token refreshes silently before the send through the same
  shared, coalesced, time-bounded path the rejection recovery uses; the
  expiring token is never even offered to the backend. No user interaction,
  no failover, no message.
- **A machine with no microphone is an environment state, not a detector
  crash.** The wake listener used to burn its restart budget against
  "no target node available" in seconds and latch off with crash wording.
  It now announces once, in plain words, that no microphone is available,
  re-probes every minute outside the crash-latch budget, and recovers only
  when audio actually arrives. A recorder that merely spawns on a
  deviceless machine dies a beat later and proves nothing. The
  silent-recorder case (opens, delivers nothing) keeps its prompt
  excluded-backend restart under the new `no-audio` failure reason.
- **Surfaces adopt their daemon again.** The adoption gate band-checked the
  daemon's artifact version (1.28.x) against the surface's SDK version
  (2.x), so every 2.x surface refused the daemon it was released alongside
  and silently ran local-only since sdk 2.0.0. The identity probe now reads
  the `platformVersion` the daemon's `/status` already serves and
  band-checks platform build against platform build; a daemon too old to
  report one is still judged by its artifact version.

## [2.0.21] - 2026-08-21

### Fixed

- **A rejected OpenAI subscription token recovers instead of failing the
  turn.** The Codex backend refusing a stored token (expired past its
  timestamp, revoked mid-lifetime by a login elsewhere or a password change,
  or entitlement lost) now takes one recovery path: a single process-wide
  refresh attempt with the rotating refresh token, coalesced across
  concurrent callers so a revocation storm spends the refresh token exactly
  once, skipped entirely when another caller or process already refreshed,
  and bounded to a 30-second token exchange. On success the turn retries
  once and narrates the retry; on an answered 4xx, the authorization server
  refusing the grant, the error says the subscription session has ended and
  to sign in again; on a transport failure or 5xx the original rejection
  surfaces, because telling a user to re-login over a token-endpoint blip is
  a lie. A persist failure after a successful refresh keeps the refreshed
  session in memory rather than discarding it.
- **The subscription-auth wording never mentions an API key.** Every path
  by which a subscription dies previously funneled into surfaces as "the
  provider rejected your API key", which read as "your subscription is not
  there" to a logged-in subscriber.

### Changed

- `resolveSubscriptionAccessToken` no longer proactively refreshes a
  near-expiry OpenAI token; the provider's rejection path owns refresh
  uniformly. An expired token costs one rejected request and recovers
  through the same code as a revocation.
- `exchangeOAuthRequest` failures carry a typed `OAuthTokenExchangeError`
  with the answered status, and every token exchange is time-bounded.

## [2.0.20] - 2026-08-21

### Breaking

- **`registerPaymentsGatewayMethods` returns a promise and resolves after
  boot recovery completes.** A composition must await it; an un-awaited
  caller still works but serves 501 for the payment verbs during the
  recovery sweep. The sweep itself is leadership-gated (a non-leader node
  sweeps nothing), timeout-bounded per record (`RECOVERY_IO_TIMEOUT_MS`,
  overridable through `PaymentsServiceDeps.recoveryIoTimeoutMs`), and
  reports every settlement or skip through the new `onRecoverySettled`
  and failures through `onRecoveryFailure`.

### Added

- **Interrupted checkouts recover at boot.** A journal record left by a
  crash settles by phase: never-submitted work releases its budget hold
  and closes with an owner notice; a record at the point of submitting is
  held and reported honestly, and closes on a later boot when its
  purchase record is verified on the ledger; a completed submission
  closes only after that same verification. Interrupted approval and veto
  windows settle by their own rules using the delivery report the journal
  now persists (`windowDeliveries`, `windowDeadlineMs`, `windowKind` on
  `InFlightCheckout`), naming backfillable channels when notices are
  known to have landed and refusing conservatively when nothing can be
  verified. Owner notices fire at most once per record across restarts.
  New surface: optional `PaymentsGatewayService.recoverInterruptedCheckouts`,
  `PurchaseLedger.has`, `PaymentsServiceDeps.armingPageCleanup` (identity
  only; payments code cannot mint browser access).

### Changed

- **`checkOwnerApproval` compares content whenever the approval carries a
  fingerprint and the caller names its payload**, independent of the
  taint-clearing flag. Strictly narrowing: a swapped payload that
  previously authorized by action id alone now refuses with
  `different-content`.
- The checkout submit flush is reordered after the purchase-record write,
  so a crash in that span leaves the held possibly-submitted verdict
  instead of a closed record nothing verified. `PaymentNotifier.deliver`'s
  kind union gains `'notice'` for recovery settlements; kind-ignoring
  implementations are unaffected. `PaymentNotifier` and `PurchaseLedger`
  live in `payment-ports.ts` with compatible re-exports. `CheckoutPhase`
  drops the never-written `'abandoned'` member.
- The WebSocket upgrade's 401 body states the two supported upgrade-auth
  paths (Bearer header or session cookie); the React Native and Expo
  docs, examples, and the shipped JSDoc show the header-carrying socket
  wrapper, which was previously absent and left examples that could
  never connect.

### Fixed

- The wake, voice, and Google setup surfaces carry the corrections from
  the source verification pass: the setup runbook names the real status
  command, the OpenAPI generator's stale count comment is gone, the
  Home Graph relation constants type the machine-written relation
  distinctly (`MACHINE_WRITTEN_HOME_GRAPH_RELATIONS`), the root coverage
  index is regenerated from its real producer, and gendered owner
  pronouns that had crept back into emitted strings are purged with their
  pins updated.


This file tracks breaking changes, additions, fixes, and migration steps for each release of `@goodvibes/engine/platform`. Every release **must** have a corresponding `## [x.y.z] - YYYY-MM-DD` section before it can publish, the changelog gate refuses a release the file does not describe.

## [2.0.19] - 2026-08-21

### Added

- **The browser-checkout seam: a daemon composition can now wire the
  payments checkout verbs to a real browser.** `composeDaemonBrowser`
  (exported from `platform/control-plane`) accepts an `onBrowserCheckout`
  callback and hands the composition a `BrowserCheckoutSeam`: the
  `cardFieldGuard` the engine scrubs against, a `driverFor` factory whose
  drivers refuse to type card material unless that same guard instance is
  armed for the session and page, an `armSubmitApproval` path for the
  place-order click that payments code cannot reach on its own, and a
  `describeSubmission` hook so a composition that reads the merchant's
  response can report an order id, a challenge, or a confirmation.
  Passing both `browserGateway` and `onBrowserCheckout` is a configuration
  error and now fails loudly instead of silently dropping the seam.
  `PaymentsServiceDeps` gains an optional `cardFieldGuard` so the payments
  service binds to the seam's guard instead of minting its own.

### Changed

- **`CheckoutPageDriver.fillSecret` is removed in favor of `fillSecrets`.**
  The single-field method resolved its target against a snapshot that its own
  typing could invalidate, so a driver calling it once per card field lost
  every field after the first against a real browser. `fillSecrets` takes the
  whole batch and resolves every target before typing any of them. Every
  implementation of the port (the daemon's browser driver, the fixture used in
  tests) must supply `fillSecrets`.
- **`BrowserEngine.fillSecret` is renamed to `fillSecretBatch`** and takes a
  `fills` array instead of one ref/value pair, for the same reason. A resolve
  failure anywhere in the batch is now reported as `failedRef` on the return
  value rather than thrown, so a caller can always name which target stopped
  it; see `checkout-page.ts`'s `fillSecrets` doc comment for the port's full
  throw contract.
- **`CheckoutPageDriver.submitOrder` gains `verified: boolean`.** `false`
  means the click was issued and the reservation is committed as a
  conservative default against a double-spend, but nothing confirmed the
  merchant actually accepted the order; `PurchaseRecord.outcome` now records
  `'submitted-unverified'` rather than `'purchased'` in that case, and the
  owner report says so plainly instead of claiming a confirmed purchase
  nothing here watched complete.

### Fixed

- **Execution plans round-trip through their own markdown again.** 2.0.18's
  prose cleanup changed `toMarkdown`'s status separator to a comma, but
  `parseFromMarkdown` reads dash separators, so re-parsing a plan the sdk
  itself wrote swallowed the status label, agent id, and dependency
  parenthetical into the description. The separator is parser grammar, not
  prose: the emitter now writes the ASCII double-hyphen the parser has always
  accepted, old files with dash separators still parse, and a regression test
  round-trips a plan whose descriptions contain commas. Files written by
  2.0.18's emitter parse as description-only, exactly as they did before this
  fix; their statuses cannot be recovered unambiguously and are not guessed.
- **The card-material redactor no longer disarms while the typed digits may
  still be on the page.** `checkout-flow.ts`'s pre-click refusal, genuine
  post-click ambiguity, and 3-D Secure challenge exits all used to disarm the
  guard unconditionally, the challenge exit worst of all, since the owner is
  sent back to that very page to finish verification. Disarming is now bound
  to the page's actual state (`BrowserEngine`: on navigate, on a navigating
  click, on tab close, on session close) instead of to the flow's own guess
  about whether the digits are gone, and `CardMaterialRedactor.disarmSession`
  is wired into session teardown so material cannot outlive its session.
- **A submitted order is `verified` only when `describeSubmission` actually
  found evidence.** Being wired was previously enough on its own to mark a
  submission `verified: true`; a composition that looked and found nothing (a
  declined card, an error page, a spinner) produced outcome `'purchased'` and
  a "Bought it." report regardless. `CheckoutSubmissionDescription` gains an
  optional `confirmed` flag, and `verified` now requires an order id, a
  challenge, or an explicit `confirmed: true`.
- **Mail correlation now recognises `submitted-unverified` purchases, not
  only `purchased` ones.** `correlatePurchaseMail` excluded every outcome but
  `'purchased'`, so a default composition with no `describeSubmission` wired,
  whose purchases are always `submitted-unverified`, could never recognise
  its own confirmation mail arriving, the exact case whose report tells the
  owner to check the merchant's order history. A correlation match still never rewrites
  the stored record; it recognises the mail, it does not re-verify the
  purchase.
- **Card-number redaction now catches every separator a checkout mask
  plausibly uses**, not only a plain space, a non-breaking space, and a
  hyphen. A dot mask, an en dash mask, a newline mask, and an underscore mask
  all left the PAN readable in page-derived text while the redactor was
  armed.
- **A submit refusal no longer forwards page-authored text into the
  owner-facing reason.** A stale-ref or untrusted-effect refusal's underlying
  message can name the element it was trying to click, which a hostile page
  controls; `checkout-flow.ts`'s reason string now comes from a fixed, safe
  description per refusal kind instead of the driver's raw message.
- **A card-fill failure now names the field that actually failed.**
  `fill-card.ts` used to blame `request.targets[0]` for any thrown fill
  error, regardless of which target in the batch actually stopped it, since
  the port's per-field failures are now reported structurally by target name
  rather than by array position.
- **`armSubmitApproval` is one-shot.** The composition-only approval path
  used to sit on the engine unconsumed for its whole TTL, blessing every
  submit issued in that window; it is now consumed on the first submit check
  it clears, whatever that check decided.
- **`voice.wake.model.get` works over REST for the first time.** The handler
  read its parameters off the top of the invocation envelope, where a REST
  GET never puts them, so every request failed with `component must be one
  of … (got "")` on every daemon build since the verb shipped; the webui's
  wake-word feature was broken by it. The handler now reads parameters
  through `readInvocationParams` like the rest of the route modules, and a
  regression test invokes it with the real REST envelope shape.
- **`payments.purchases.list` honors a `limit` that arrives as a query
  string.** A GET's query values are always strings, and the handler
  accepted `limit` only as a number, so real REST callers silently got the
  default of 100 no matter what they asked for. Numeric strings now parse;
  junk still falls back to the default exactly as a wrong-typed value did.
- **`payments.cards.create` validation failures are field-named 400s, not a
  blanket 500.** Field reading and validation used to run inside the same
  catch as the storage write, so a bad expiry month surfaced as "Storing the
  card failed. Nothing was saved." Validation now runs before the storage
  try/catch and names the offending field; only a genuine storage failure
  keeps the 500.

## [2.0.18] - 2026-08-21

### Added

- **The desktop companion app is a first-class wake surface.** `WakeSurface`
  widens to `tui | agent | webui | app`, with a `voice.wake.surfaces.app`
  config row (default off, like webui) so the app's webview runtime can gate
  wake-word listening on a real setting instead of being permanently
  inactive.
- **`atomicWriteFileSync` accepts bytes.** The data parameter widens to
  `string | Uint8Array` with the string path byte-identical, so binary
  assets (WASM extractions, model files) get the same temp-then-rename and
  fsync semantics instead of hand-rolled copies per surface.
- **`goodvibes-train-status`, the release-train cycle at a glance.** A
  read-only toolchain bin that renders one table across the family's local
  checkouts: sdk pins vs the latest published version, unreleased and
  unpushed commit counts, and a suggested action per repo. It mutates
  nothing; the ship decision stays with each repo's own release machinery.
- **`registerPaymentsGatewayMethods` is exported from the control-plane
  barrel.** The registrar and its service types existed but no import path
  reached them, which forced the standalone daemon to duplicate handler
  bodies; compositions can now attach the payments verbs directly.
- **`PurchaseRecord` carries `merchantDiscovered`.** The purchases wire
  schema requires the field; the stored record type now matches it, so a
  ledger row can say which safeguard path (taint check for a named
  storefront, judge for a discovered one) the purchase went through.
- **`latest` dist-tags are aligned after every publish.** A post-publish
  pass converges each package's `latest` to its highest stable version, so
  two interleaved releases of different versions can no longer leave the
  monorepo's dist-tags pointing at mixed versions.

### Changed

- **A partial npm publish is now a resumable state, not a wedge.** The
  prepublish registry check classifies per package and resumes a
  same-version run, refusing only when a published package records a
  `gitHead` from a different commit (another writer, or a force-moved tag).
  Previously any partial state blocked every re-run of that version forever.
- **Toolchain config is validated, not cast.** `parseToolchainConfig` checks
  the types of present fields with schema errors naming the field path,
  while resolvers keep owning requiredness and defaults, so partial
  `enginePin`/`perJobGreen` sections parse exactly as before.
- **`per-job-green`'s fallback path matches its primary path.** The
  check-suites fallback now scopes to check runs attributable to the target
  workflow and treats a skipped job as a failure, so an Actions API brownout
  can no longer produce a green verdict from foreign or skipped checks.

### Fixed

- **One bad SSE subscriber no longer kills the domain event feed for
  everyone.** Listener exceptions are contained per listener, mirroring the
  WebSocket path.
- **A torn checkpoint manifest is quarantined instead of poisoning
  `init()` forever**, and the JSON file store fsyncs both the temp file and
  its directory.
- **Retrying a runtime task reassigns ownership to the new agent**, so a
  later cancel reaches the agent actually running it.
- **Relay ephemeral ECDH keys are non-extractable as documented**; only the
  persistent identity key remains exportable.
- **`release-cut` converges on rerun.** A partially-completed prior cut is
  detected and finished (missing tag created, complete cut a no-op,
  conflicting tag refused) instead of double-bumping the version.
- **`SHA256SUMS` manifests are verifiable where they land.** `--verify`
  resolves recorded names against the manifest's own directory, matching
  what `--out` writes and what `sha256sum -c` expects in a download
  directory.

## [2.0.17] - 2026-08-15

### Fixed

- **Signing in to a provider subscription now works platform-wide, not just on
  the surface where the browser opened.** Subscription sessions (the
  ChatGPT/Codex OAuth tokens behind `openai-subscriber`) were stored per
  surface, while every conversational turn runs in the daemon, so a login
  completed in the terminal wrote a file the daemon never reads, and the
  daemon kept refreshing whatever stale session it had. Measured live: a
  fresh sign-in, followed by every turn failing "OAuth token exchange failed
  (401)" against a revoked ten-day-old token. A successful login that changes
  nothing is indistinguishable from the login being lost. Subscriptions now
  live in the shared tier (`~/.goodvibes/shared/subscriptions.json`): a login
  from any surface is immediately visible to the daemon and every other
  surface. Existing per-surface records fold in automatically on first read, newest record per provider wins, legacy files are never modified, and the
  fold happens once. `sharedSubscriptionsPath()` is exported for products
  that construct their own subscription manager.

## [2.0.16] - 2026-08-15

### Fixed

- **One tool schema no longer breaks every turn through strict
  OpenAI-compatible gateways.** The edit tool's `occurrence` parameter
  declared its string-or-integer union with the JSON-Schema keyword `oneOf`.
  Some OpenAI-compatible request validators, abacus RouteLLM among them, as
  of a recent server-side tightening, forbid `oneOf` inside tool parameter
  schemas and reject the ENTIRE chat request with "Extra inputs are not
  permitted", so every conversational turn through such a provider failed no
  matter what was asked. The union is now `anyOf`, which validates
  identically for these disjoint branches and is the keyword OpenAI's own
  function-calling schemas use. A wire-compatibility test walks every tool
  schema module and keeps `oneOf` from coming back.

## [2.0.15] - 2026-08-08

### Fixed

- **The keep-awake inhibitor can no longer paint an authentication prompt over
  a running terminal UI.** When the platform holds a sleep inhibitor during
  real work (`power.inhibitWhileWorking`), a host whose polkit rules require
  authentication for that inhibit class, typical for tmux or SSH sessions
  that logind does not count as an active seat, got systemd's interactive
  auth agent registered on the controlling terminal: "authentication is
  required to inhibit system sleep", written straight over the fullscreen UI
  on every submitted turn. The inhibitor is now requested with
  `--no-ask-password`, so a polkit refusal is an immediate silent exit that
  lands in the already-handled denied-classes path: the platform simply runs
  without the inhibitor there, exactly as it does on hosts with no logind at
  all. Pinned by a test on the inhibitor argv. Setting
  `power.inhibitWhileWorking: false` remains the way to opt out of keep-awake
  entirely.

## [2.0.14] - 2026-08-08

### Fixed

- **Post-wake capture ends when the speaker stops, on real microphones.** Two
  things defeated the room-measured silence floor in live use. A headset's
  automatic gain control ramps its gain back up after speech stops, so the
  noise floor RISES above the level measured before the wake word, no frame
  ever reads as silent again. And a close microphone hears breath: each short
  burst reset the consecutive-silence clock to zero. The floor now follows the
  room during capture, a rolling minimum over the last 1.5 seconds tracks the
  quiet dips between words, and the effective floor rises with it, guarded so
  it can never climb into actual speech (capped at a third of the tracked
  speech level). And a loud burst shorter than `voice.wake.speechRetriggerMs`
  (new setting, default 150 ms; 0 restores the strict old rule) counts as part
  of the silence instead of restarting the clock, breath and mouse clicks no
  longer hold the microphone open. An explicit `voice.wake.silenceFloorRms`
  still freezes the floor completely: a pinned value is pinned.
- **Every completed wake capture now leaves a receipt** in the voice
  diagnostics: the floor it started with, where the rolling floor ended, why
  the capture stopped (silence, ceiling, requested), how long it ran, and how
  many sub-threshold bursts were absorbed. "It kept listening" is a number now.

### Added

- **Spoken output reads prose, not markdown.** The shared spoken-turn pipeline
  strips formatting before synthesis: heading marks, bold/italic/strikethrough
  markers, link and image syntax (the text survives, the URL does not), list
  bullets, blockquote marks, table plumbing (cells read as a list), horizontal
  rules, and raw HTML tags. Fenced code blocks are not read at all, the voice
  says "Code block omitted." once, even when the fence opens and closes across
  separate streaming deltas. Identifiers like snake_case and math like 2*3
  survive untouched.

## [2.0.13] - 2026-08-07

### Added

- **`platform/runtime/bootstrap`, `platform/runtime/security`,
  `platform/runtime/shell`, and `platform/runtime/transport` are now published
  subpaths.** Products that alias names out of these runtime surfaces had only
  the grouped namespace objects to reach them through, which forced eager
  module-scope reads (`export const X = bootstrap.X`) in their own barrels.
  Bun's single-file compiler emits module bodies in an order that varies
  build-to-build, and an eager read can land before the module that defines the
  binding, the compiled binary then dies at load with a ReferenceError on SOME
  builds of identical source (observed live: the same agent commit failed CI's
  binary smoke, passed it on rerun, and failed the darwin-arm64 release leg).
  With registered subpaths, a product barrel can use grouped live re-exports
  (`export { X } from '<subpath>'`), resolved by the module system, not read
  at module scope, exactly how `platform/runtime/operations` already fixed
  this same class once. All four barrels were already public API through the
  runtime namespace; this changes how they can be reached, not what they
  expose.
- **The toolchain `post-build-smoke` now scans the artifact for that pattern.**
  After the banner check, the smoke reads the compiled artifact and fails if
  the embedded bundle contains any top-level `var X = exports_Y.Z` eager
  namespace read, even when this particular build booted, because the next
  rebuild of the same source can reorder and die. A booted binary is safe
  forever (order is baked at build time); the sentinel exists so the lottery
  itself cannot ship.

## [2.0.12] - 2026-08-06

### Fixed

- **Post-wake capture now ends when you stop talking, in a room that is not
  silent.** The level at which a frame counted as silence was a fixed constant
  (180 on the int16 magnitude scale, about -45 dBFS). In any room whose steady
  background sits above it, a fan, a compressor, traffic through a window, no
  frame was ever silent, so `voice.wake.silenceStopMs` never accumulated and
  EVERY capture ran the full `voice.wake.captureMaxSeconds` however long ago the
  speaker had finished. The floor is now measured per utterance from the audio
  captured just before the wake fired, and placed 12 dB above the room's own
  noise. That window is mostly the wake phrase itself, so the measurement reads
  the quiet frames inside it, inter-word gaps and stop closures, where only the
  room is left, rather than its average level, which would measure the speaker
  and put the floor over their head. The measurement is clamped into [180,
  1440]: it can never fall below the old constant, so a genuinely quiet room
  behaves exactly as before and no sentence starts getting clipped, and it can
  never rise past the point where the next thing above the floor would be the
  speaker. With no pre-roll to measure, the constant stands unchanged.

### Added

- **`voice.wake.silenceFloorRms`** pins the silence floor instead of measuring
  it. 0, the default, measures. A number is used exactly as given, including
  below the built-in 180, raise it if capture keeps running after you stop,
  lower it if capture cuts off while you are still speaking. It reaches both
  capture paths, post-wake and push-to-talk.
- **`voice.wake.captureMaxSeconds: 0` removes the ceiling.** Speech-to-text
  imposes no length limit of its own, so the ceiling was always policy rather
  than a technical bound, and a long dictated thought is a real thing to want.
  The default stays at 10: the ceiling is the backstop for the OTHER stop
  condition failing, and silence-stop is only dependable now that the floor is
  measured, which is why these two ship together. With the ceiling off, silence
  (post-wake) or the key release (push-to-talk) is the only thing that closes
  the microphone.

- **The exec sandbox note now names the way through the boundary, not only the
  boundary.** A network-isolated run already said host `localhost` services were
  unreachable and that the daemon on 127.0.0.1 would refuse connections from
  inside. Being told only what does not work left the next move unstated, and a
  turn that wanted daemon or settings state kept reaching for it anyway, a
  second `curl`, then `systemctl`, then a port check. The note now names the
  built-in tools that answer those questions from outside the boundary:
  `goodvibes_context` (`summary` for runtime and daemon state, `config_get` for
  a setting) and `goodvibes_settings` for changing one. Still one line.

## [2.0.11] - 2026-08-06

### Fixed

- **An unnamed voice request now goes to the provider the user actually
  configured.** When a transcription or synthesis request named no provider,
  the registry returned the FIRST registered provider with the capability, a cloud provider, by builtin registration order, even when that provider
  had no key and the host carried a fully provisioned local engine. On a
  machine set up for local voice, every wake-word transcription died with
  "OpenAI API key missing" while the user's working whisper was never asked,
  and no settings key could override the pick. Unnamed requests now prefer
  providers that report themselves configured, with a configured local
  engine first (free, offline, no key, provisioned precisely so unnamed
  requests use it), then any other configured provider in registration
  order. When nothing is configured the old first-registered pick remains,
  so the resulting error still names one concrete provider. A named
  provider keeps exactly its previous semantics, for all four capabilities
  (speech-to-text, synthesis, streaming synthesis, realtime).

## [2.0.10] - 2026-08-05

### Fixed

- **A new turn is no longer finished by the previous turn's ending.** A client
  opened a fresh event stream per turn and presented no `Last-Event-ID`, so the
  gateway's catch-up replay handed the new stream the tail of the previous turn
 , that turn's `TURN_COMPLETED` included. The frame appended the previous
  turn's final assistant message a second time (the store-boundary dedupe
  already covered that symptom and stays; an honest crash-replay produces it
  too) and, worse, marked the new turn's renderer finished, so every real frame
  of the turn actually running was dropped as post-terminal noise. That turn had
  already been billed for. Fixed at the cause on both sides: an SSE stream now
  surfaces the position it reached (`onEventId`, and `lastEventId` on the
  handle it returns), the runtime-event connector remembers that position per
  URL across stream LIFETIMES rather than only across one stream's own
  reconnects, and the gateway, which did honour the header, no longer falls
  back to the full catch-up window when it cannot resolve the position it was
  handed. Event ids are random per record, so an id that has aged out of the
  ring cannot be compared against one that has not; a client stating a position
  now gets silence and a stated `resume` outcome on the `ready` frame instead of
  a guess that costs a turn.
- **A terminal frame can only finish the turn its consumer is rendering.**
  Defence in depth for the replays resumption cannot prevent. Turn frames carry
  a `turnId`, and the new turn-lifecycle gate (`createTurnLifecycleGate`) binds
  per session to the turn that session was last seen to START: a frame for any
  other turn is ignored, and a terminal frame for a turn the consumer never saw
  run is refused outright rather than allowed to bind. A client attaching
  mid-turn still renders the turn in flight, and frames carrying no `turnId` are
  never withheld. On by default in the SDK's own SSE clients, a consumer that
  passes nothing is protected; `turnScope: { turnId }` pins a connection to a
  turn it submitted, `turnScope: 'off'` opts out.
- **One hosted turn no longer starves every session's heartbeat.**
  `HostedSessionSpineIntake.tick()` awaited delivery, the whole turn, inside
  its own re-entrancy guard, so while any ONE hosted session was answering, no
  other session was heartbeated on the shared spine. A hosted session whose
  spine participant goes stale stops receiving its own steers and starts getting
  background agents instead: the conversation keeps answering, from the wrong
  thing. The stale clocks also read as idle to the session reaper, which is how
  a session with a turn plainly still running was closed "idle-reaped" (the
  liveness probe covers the reaper's symptom; this is the starvation under it).
  The guard now covers SCHEDULING only, and delivery is detached into a
  per-session lane: a session's own turns stay serial and in order, other
  sessions do not wait behind them, a tick that fires mid-turn never hands the
  same message over twice, and an error out of a detached delivery is reported
  exactly where `tick()` used to report it. `drainDeliveries()` is there for a
  caller that needs the outcome rather than the scheduling.
- **A turn nobody is watching no longer falls back to the host.** The exec
  sandbox always answered "is there a boundary for this command", and when the
  answer was no, the gate off, `sandbox.enabled` off, or the host unable to
  provide one, the command ran directly on the host with an honest note. For a
  terminal that is right; for a daemon-hosted conversational turn it was how one
  reached the whole process table, the owner's `/proc`, and their terminal. A
  composition now states a CONTAINMENT POSTURE: `host-allowed` is the unchanged
  default, and `required` refuses the command instead, naming why the boundary
  was absent. `background: true` is refused under `required` too, since a
  detached command cannot be contained at all. Hosted sessions are `required`
  by default, and a `workstream` spawn is granted the host per spawn by the
  product composing it, never by the model, the wire, or a tool argument.
- **The frozen catastrophic block now runs on the detached path too.** A
  `background: true` command returned before `runCommand`, so everything checked
  there was not checked for it, including the unconditional block the exec docs
  describe as always in force. Measured on a real host under the daemon's own
  service environment: an identical witness command reported 5 processes and a
  masked `$HOME` in the foreground and 581 with `$HOME` readable in the
  background. The boundary itself never failed; this path never entered it. The
  guard call moved to the one point every path goes through. The boundary
  exemption for detached commands is legitimate and stays, a bwrap boundary is
  `--die-with-parent`, but it is no longer silent, and the LIST is untouched:
  this changes where the existing block runs, never what is on it.
- **The owner's terminal is untouchable.** A new exec guard refuses a command
  that drives an existing tmux session, window or pane this platform did not
  create, send-keys, kill, resize, attach, respawn, rename, with a refusal
  naming the rule. Ownership is by name (`goodvibes-…`, plus names a
  composition registers), because a pane id proves nothing about who made it.
  Creating and driving the platform's own sessions stays allowed, and so does
  reading tmux state. Off unless a composition enforces it; hosted sessions
  enforce it in every posture. The frozen catastrophic block is untouched.
- **A surface home can refuse a second live writer.** `claimSurfaceHome`
  records the owning pid at `<home>/.goodvibes/<surface>/owner.json` and a
  second LIVE process claiming the same home is refused by name, so a second
  agent forked onto a live home stops at boot instead of racing the first over
  its session store. Every uncertainty resolves toward letting the boot proceed:
  a dead pid, a recycled pid now running something else, and an unreadable
  record all read as "nothing holds this home". Opt-in per composition
  (`homeSingleWriter: 'claim'`), because a terminal is legitimately run twice.

### Added

- `CONVERSATIONAL_DIAGNOSIS_SECTION`, the DO half of the conversational
  contract, issued to conversational spawns and to a hosted session's base
  prompt: report the state and propose the fix rather than performing it
  uninvited, never restart the owner's applications or type into their terminal,
  and back a "fixed" claim with the live evidence it rests on.

## [2.0.9] - 2026-08-05

### Fixed

- **Two writers of one store no longer destroy each other's work, and a store
  that cannot be written no longer kills the process.** Every atomic write now
  uses a temp file named per write instead of per process, and the sweep of
  leftovers only reclaims files old enough to be crash debris, a temp file
  still being written by another process, or by this one on another thread, is
  left alone. Periodic snapshots that rebuild themselves (the watcher store
  first among them) write through a variant that logs the path and errno and
  returns the failure, so a save that fails inside a background tick is a log
  line rather than the end of the process.
- **A dead runtime record can no longer make the platform unreachable.** The
  daemon endpoint record is a hint now: liveness-checked before trust, reaped
  with a receipt when stale, and discovery falls through to the live daemon.
  Reads and writes of daemon-owned settings share one resolution, so a
  successful write is immediately readable.
- **Wake-word transcription is daemon-first.** A surface ships captured audio
  to the connected daemon's speech-to-text and falls back to its own process
  with a stated reason, which process owns the engine stops mattering.
  Failures leave evidence (provider, config source, exception) in diagnostics
  instead of vanishing with the notification.
- **Reminders respect being heard.** An occasion nudge raises once at the
  lead boundary and at most once on the day; between those it stays open and
  enumerable but quiet. Replying to a reminder records an acknowledgment in
  the same turn and mutes that occurrence; a remember-only occasion about the
  owner in person never pushes at all. Machines already over-nudged reconcile
  on first boot, receipted. The complaint remedy ladder is contract: mute the
  occurrence, adjust the occasion, and whole-feature-off only on an explicit
  feature-naming yes.
- **Exec output never lies by omission.** Truncation carries a counted marker
  at every verbosity for both streams; the sandbox states its own isolation
  in results; and the permission guard's classifier no longer denies ordinary
  diagnostics (null-delimited reads, file-reading substitutions) while
  backtick command-name assembly, previously invisible to the parser, is
  now caught structurally. The frozen catastrophic list is untouched.
- The tool-activity label holds still: it names the tool instead of streaming
  its argument characters.

### Changed

- **Provisioning proves itself.** The managed voice installer repoints paths
  that belong to superseded manual installs (naming each replaced path in the
  receipt), only when a managed root is known and only across a path
  boundary, and ends with a spoken-and-transcribed round trip, "provisioned"
  is only ever reported after the proof passes.
- **Setup completes the inferred intent.** A general setup contract ships:
  complete the ask, propose inferred extensions with a one-line approval,
  ask short questions at genuine forks, and never hand the user a command, with the four solution shapes (guided walkthrough, managed browser
  automation, official CLI, question-driven up to an outcome interview)
  stated generally. Wake-word setup implies speech-to-text as its first
  instance; the Google walkthrough ends with paste-the-values-here and a
  same-reply consent link via the new non-blocking consent session.
- Clipboard image paste is platform machinery (Wayland and X11), with an
  honest named-package message when no reader exists.
- `occasions.finalStretchDays` is retired, under the two-touch cadence it
  governed nothing. Files carrying it migrate with a receipt (owner-only on
  disk, in-memory for readers) and load clean.

## [2.0.8] - 2026-08-05

### Fixed

- **The daemon's answers match its own contract, and a test now proves it.**
  `profile.get` leaked two internal properties past a strict schema, so every
  strict client's profile reads failed ("Ensure the daemon is running the
  matching GoodVibes contract version"), the daemon could not tell its owner
  their own address. The response is now an explicit wire projection, `section`
  is a declared contract property, and `profile.provenance` correctly declares
  its null for hand-edited fields. A conformance test runs the real route
  handlers' responses through the same validator clients use, across the whole
  profile and occasions families.
- **Session event streams carry what the agent did, scoped to the session.**
  The hosted-session event stream omitted the tools domain (a remote viewer
  saw everything said, nothing done) and delivered every session's frames down
  one session's stream. Render-grade domains and per-session scoping now, in
  the companion-chat stream too.
- **One control-plane store.** A path-derivation defect made every daemon boot
  rewrite a legacy unscoped store the broker never reads. The fold now takes
  its path from the broker, legacy duplicates are quarantined with a receipt,
  and the stores that still lived only at the legacy location migrate to the
  surface-scoped home on boot, receipted and idempotent.
- **Browser automation cannot touch your browser.** Managed launches resolve
  only into the platform's own profile directory (traversal-hardened), one
  session is reused instead of relaunch-looping, retries are capped, unknown
  tool errors name the tools that exist, and the engine refuses to type into
  sign-in pages, it hands the URL back instead.

### Changed

- **Connecting Google is one action.** Discovery decides the path before
  anything runs: a stored credential proves itself with zero actions; a stored
  client goes straight to one consent URL carrying every needed scope (mail
  read, send, calendar) in a single consent; a signed-in gcloud CLI is a real
  source; the guided path never mentions credential files (their download flow
  is not documented by Google) and costs exactly one copy-paste for a stated
  reason. No filesystem scanning, a credential file is used only when you
  point at it. A dead grant is diagnosed once in plain words (including the
  wrong-account case) instead of retried; removing a stored credential takes
  your explicit yes; a finished run proves itself with a live mail and
  calendar read.
- **Dialing the connected host has its own switch.** `daemon.enabled` kept its
  historical meaning and silently disabled half the platform's dial paths on
  machines that set it. It now means only "adopt your own daemon";
  `daemon.connectedHost.enabled` (default on) governs dialing, with a
  receipted migration for existing files.
- The settings catalog carries the connector keys the daemon really reads
  (calendar, google, email, 22 described settings), and operator catalog
  search understands plain words like "google" instead of answering nothing
  out of 434 methods.

## [2.0.7] - 2026-08-02

### Changed

- **A conversational turn is told to understand what it captures, not just
  file it.** The capture contract now instructs the turn to read what a shared
  thing implies and fold that into the same answer, an itinerary also means
  an away-span said back in plain words, travelers who are people in the owner's life,
  and durable facts about the destination, and then to USE what it stored:
  name collisions with existing plans and offer the obviously useful next
  things once (a reminder before departure, weather at the destination).
  Capturing and inferring are part of answering; anything beyond the
  conversation, booking, monitoring, a standing job, is still proposed and
  waits for a yes.

## [2.0.6] - 2026-08-02

### Fixed

- **A conversation stays a conversation.** The conversation gate's explicit
  no-chain decision is now authoritative: the keyword heuristic that
  normalizes review-shaped root tasks into write-review-fix-confirm chains
  yields to a caller that suppressed the chain, so a chat message whose
  transcript happens to contain "review the route" gets an answer, not an
  owner/engineer/reviewer chain. A declared reviewer/tester template is still
  normalized, naming the role is a statement, matching prose is a guess.
- **The reply a person sees is the answer.** A chained agent's recorded
  output now carries what it actually found or did; the chain status line
  ("passed (review 10/10); commit skipped …") stays with the operator
  progress feed and the chain journal, and never rides a channel reply.
- **Each answer appears once.** The two agent-completion reporters (runtime
  bus and the pending-reply poller) raced and could store the same reply
  twice; the session broker now stores one completion per agent.
- **The daemon settings file is rewritten only by the daemon.** Clients
  applying the payments-budget rename migrate their in-memory view and leave
  the file bytes untouched, no write, no receipt. The daemon folds the
  rename, the receipt, and a reader floor into one atomic write, so an older
  reader refuses loudly, naming both versions, instead of silently skipping
  the owner's spending limits.
- **A chat session is filed as a chat.** Channel-originated sessions get the
  new home-scoped `channel` kind derived from their surface instead of
  defaulting to a TUI project session rooted in a filesystem path, rollover
  re-derives the classification, and a sender on the channel's owner
  allowlist is attributed as the owner principal instead of unknown.

### Added

- **Personal information shared in conversation gets captured.** A
  conversational channel turn, which previously spawned with zero tools, now carries read/find/fetch plus the new `profile` capture tool, bound to
  per-run owner authority that never travels in tool arguments. A pasted trip
  itinerary lands in the owner profile's Plans section with its dates,
  flights, travelers and confirmation number, and the reply states concretely
  what was stored. Configurable via `profile.conversationalCapture` (default
  on) and `profile.ownerChannels` (defaults to the occasions nudge channel).

## [2.0.5] - 2026-08-02

### Changed

- **Money settings hold the amount you would say out loud.** The payment
  budget keys drop their unit suffix, `payments.budget.perPurchaseCeiling`,
  `dailyItem`, `dailyOverage`, `overageToleranceDailyAllowance`, and hold
  plain amounts in the configured currency: `100` is a hundred dollars,
  `19.99` is nineteen ninety-nine, written exactly as you gave them, decimals
  allowed and never forced. `$100`, `100.00` and `100` all mean the same
  hundred. Existing files migrate on load with a receipt; your limits are
  unchanged, only how they are written. Money detection is schema-typed now
  (`unit: 'money'`), not name-sniffed.

### Fixed

- **Every platform state store writes atomically and survives corruption.**
  The watcher-store fix is now the platform rule: one shared helper gives
  every JSON store the temp-fsync-rename write and the quarantine-with-
  receipt load, so a power loss mid-write can never leave a torn file, and a
  corrupt file from any cause costs a rebuilt cache with the evidence
  preserved beside it. Eighteen stores converted outright; a handful keep
  deliberately stronger contracts (the secrets store refuses writes to an
  unreadable store rather than moving your secrets aside; the daemon settings
  tier still refuses to boot on an unparseable file, because defaults may be
  more permissive than what the file held).
- The owner-profile composition honors an injected home directory, an
  embedder's runtime can no longer fall through to the login home's profile.

## [2.0.4] - 2026-08-02

### Fixed

- **A corrupt watcher snapshot can no longer take the daemon down.** Snapshot
  saves are atomic, written to a sibling temp file, flushed to disk, renamed
  over the target, so a power loss or hard freeze mid-write leaves the old
  snapshot intact instead of a torn file. And a snapshot that is corrupt
  anyway (the live incident: a host freeze left valid JSON followed by NUL
  bytes, and the daemon crash-looped parsing it, once at boot, once on a
  periodic tick 47 seconds in) is quarantined beside the store with a receipt
  naming what happened, bounded so a flapping writer cannot fill the disk,
  and watcher state rebuilds from live registrations. Both halves apply to
  every consumer of the store: daemon, terminal app, agent.
- The "not a profile field" refusal names the valid field ids. It used to
  cite a documentation section, useless to the model that just guessed a
  wrong id mid-conversation, which is exactly who receives it. All refusal
  sites (set, forget, undo, and the HTTP route) now enumerate the real
  catalog from one shared formatter.

## [2.0.3] - 2026-08-01

### Fixed

- A client that inherited a daemon's bind host no longer gets refused as
  "insecure PUBLIC transport" when that host is a wildcard. `0.0.0.0` and `::`
  are listen addresses; as dial targets they reach the local machine, so the
  transport now classifies them with loopback and the other private-network
  origins. The live failure this ends: a daemon deliberately bound to
  `0.0.0.0` for LAN access left every client that imported that host unable to
  call it, profile reads included, over plain http.

### Added

- `@goodvibes/engine/terminal-shell` exports the shared conversation fold
  policy: `foldedToolResult`, `trailingBlankAfterRow`, `foldPreviewText`, and
  their thresholds. A folded transcript block is exactly one row, the header
  with its `▸ N lines` badge and the content's head riding the same line; no
  frame rows, no interior padding, no separate hidden-count marker, and no
  blank rows between consecutive folded tool rows. Both terminal products
  read these decisions from here so their renderers cannot drift apart again.

## [2.0.2] - 2026-08-01

### Fixed

- Client bundles can no longer reach in-process daemon composition code. The
  shared runtime bootstrap still carried two pre-split remnants, default
  service factories that dynamically imported `platform/daemon`'s server and
  HTTP listener, kept for an `embedDaemonInProcess` option nothing has passed
  since the daemon became its own product. Bundled into a client, those
  dynamic imports fractured the bundler's module-initialization graph: the
  turn engine could call functions from modules whose constants were never
  initialized, and every conversation turn in the packaged Agent died on its
  first message classification with a swallowed error. The default factories,
  the embed option, and the embed branch are gone; a host that enables the
  HTTP listener without injecting a factory now gets an honest "composed by
  the daemon product" status instead of a silent in-process composition. A
  source-level test pins that no static or dynamic import from the bootstrap
  reaches `platform/daemon` again.

### Changed

- The daemon adoption policy no longer has an embed input or an embed ruling:
  a host adopts an external daemon or spawns the detached standalone binary,
  and a failed detached spawn reports `unavailable` instead of quietly
  standing up an embedded daemon that the split retired.

## [2.0.1] - 2026-08-01

### Fixed

- `display.themeMode` is a declared setting. The light/dark appearance
  preference (auto | dark | light) existed only as a terminal-app-private
  descriptor, so every other component reading a settings file that carried it
  reported an unknown key on boot. It is a schema key now, beside
  `display.theme` (the color palette, the two are independent and their
  descriptions say so), with the same values and default it always had; stored
  values keep working unchanged.
- The hosted-session steer test waits for the acknowledgements it asserts
  instead of racing them, and the secret scanner carries fingerprints for the
  two deliberately key-shaped redaction fixtures at their rewritten-history
  hashes.

## [2.0.0] - 2026-08-01

### Added

- **The reachability check and the composition wiring (`platform/runtime`).**
  `reachability-check.ts` answers, at every boot, whether this is the build the
  shell actually reaches and whether it is the current release: the PATH scan,
  the bounded `--version` probe, the self-directory resolution, and the bounded
  latest-release lookup, with the notice wording in `reachability-notice.ts` and
  the install-kind question it turns on in `install-kind.ts`. WHERE the lines go
  stays with the product, because only the product knows what it can print with
  at that moment; `fallbackUpdateCommand` takes the package name for the same
  reason.

  Alongside it, the composition wiring each surface had a copy of: the agent
  graph, the channel registry, remote execution, idle power and the live-turn
  holder, managed voice setup, the session-storage handle, the code index, the
  legacy memory fold, the surface feature-flag gates and the feature-settings
  queries, and workspace registration and trust. The four that differed did so
  in exactly one way, the storage scope they wrote under, so
  `createSessionStorageServices`, `createCodeIndexServices`, `codeIndexDbPath`,
  `createStoreRerooter`, `WorkspaceTrustManager`, `detectPriorWorkspaceState` and
  `readPersistedWorkspaceTrust` take a `surfaceRoot` and the difference is gone.

- **The engine policy every surface product was writing twice (`platform/config`,
  `platform/runtime`, `platform/rewind`, `platform/pairing`, `platform/providers`,
  `platform/orchestration`, `platform/workflow`, `platform/state`, `platform/types`).**
  Twenty-five modules that answer the same question on every surface now answer
  it in one place: how a durable file is written (`atomicWriteFileSync`) and read
  back with its version gate and quarantine (`readVersioned`,
  `reapQuarantinedFiles`); what a crash leaves behind and who reclaims it
  (`runDurabilityHousekeeping` / `startDurabilityHousekeeping` over transcript
  journals, liveness markers, quarantine files and rewind-anchor sidecars, plus
  `createDurabilityServices` wiring them beside the snapshot scheduler and the
  permission rule store); where a session's WAL journal
  (`openTranscriptJournal`, `replayJournal`) and multi-instance liveness marker
  (`writeLivenessMarker`, `checkSessionLiveness`) live; the rewind turn-anchor
  registry (`recordTurnAnchor`, `resolveTurnAnchor`) and its optional sidecar;
  what a model costs and when a budget is breached (`resolvePricing`,
  `calcSessionCost`, `computeBudgetBreach`, `readBudgetAlertUsd`); the stable
  name a printed or QR pairing link should carry (`resolveStableHost`,
  `resolvePairingWebOrigin`, `mintPairingHandoff`) and the plain-language offer
  and posture copy that goes with it; the unfocused-alert gate (`FocusTracker`,
  `shouldFireAlert`); the memory-governor status projection; the daemon
  credential-status fold (`deriveCredentialAvailability`); the per-project work
  plan (`WorkPlanStore`); and the workstream draft a human reviews before
  anything is spent (`createWorkstreamServices`, the draft store, the item edits
  and the best-of-N validation).

  Everything here is policy over an injected shape, so nothing decides something
  a product owns. `WorkPlanStore` takes the surface root it writes under and the
  source it records. `resolveDaemonCompanionToken` takes the peer name it mints
  under, and `workspaceOperatorTokenCandidates` takes the surface root it looks
  under. `turn-anchors` is two layers, an in-memory registry that touches no
  disk, and an opt-in per-call sidecar for hosts that want anchors to survive a
  resume. `resolvePairingWebOrigin` reads the stored `web.*` keys and resolves
  the port through `resolveWebPort`, the same resolver that binds the listener,
  so a printed origin can never name a port nothing is listening on. And every
  priced answer in `session-cost` goes through `computeUsageCostUsd`, so cache
  traffic is billed at its own rate in exactly one place.

- **Daemon-hosted sessions (`platform/hosted-sessions`, `sessions.hosted.*`).**
  A conversation loop composed INSIDE the daemon: the same `Orchestrator`, the
  same `registerAllTools` registry rooted at a workspace, the same permission
  manager with whatever ask seam the product wired. Until now the daemon could
  SEE a surface's sessions and steer them, but the loop always ran in the client,
  so closing the client ended the work.

  One workspace floor is shared by every session in that workspace, not one per
  session. The floor's cost is a provider model-discovery pass, config file
  watchers, a plugin manager, an MCP registry and a project index, per-machine
  or per-workspace truths that duplicate badly, and two sessions editing one tree
  with two file caches would disagree about the file they both just wrote. What
  differs per session is the conversation, the queued mid-turn messages, the
  tool-call aborts and context accounting, and that is what the per-session
  `Orchestrator` and its own tool registry own. Floors are reference-counted and
  released when their last session goes.

  Five verbs, lifecycle only: `sessions.hosted.create/attach/detach/kill/list`
  (ws-only invoke, like `approvals.raise`, no REST binding).
  Driving a hosted turn uses the verbs that already exist, `sessions.steer`,
  `sessions.followUp`, `sessions.toolCalls.cancel`,
  `sessions.queuedMessages.*`, which now resolve a hosted session's id the same
  way they resolve the daemon's local runtime (`SessionLiveTurnControlsHolder`
  gained per-session bindings). Streamed tokens and tool events need no new
  channel either: the hosted loop is the ordinary orchestrator, so it emits them
  on the `turn` and `tools` runtime domains stamped with the hosted session's id,
  and the control-plane SSE stream already forwards those. The new
  `control.hosted_session_update` event carries lifecycle only.

  A steer reaches a hosted turn through the machinery that already routes one:
  the broker queues an input for a session's live SURFACE participant, and for
  a hosted session the engine IS that surface, so it collects the queued input
  and hands it to the loop (`HostedSessionSpineIntake`), the same contract
  `createWireSessionDispatch` implements for a client across the wire. The
  participant heartbeat rides the same tick, because a stale one would make the
  broker spawn a background agent instead: the conversation would keep
  answering, from the wrong thing.

  `ProviderRegistry.listDiscoveredServers()` is new for the same reason: a
  process that builds a SECOND registry has to see the same LOCAL models, and
  without it a machine's own Ollama or LM Studio was routable for the daemon's
  agents and invisible to a hosted session on the same box.

  **Detach is a setting, and its default preserves what people expect.**
  `hostedSessions.detachPolicy` defaults to `kill`, closing a client has always
  ended its work, and `survive` is the opt-in that makes a session outlive both
  the client and a daemon restart. A session may override the setting when it is
  created, and every record reports the policy that would apply on the next
  detach, so a client can show what leaving will do before it leaves. Also
  configurable: `hostedSessions.maxSessions`, `maxMessagesPerSession`,
  `terminatedRetentionMs`. All four are daemon-owned.

  Disk state gets the standing persisted-state treatment: a bounded session
  count and a bounded per-session transcript (the tail is kept), every file
  content-validated on load with unusable ones moved aside rather than dropped,
  terminated records swept on a retention window, and a load report the daemon
  states at boot. A restart restores a survive-policy session idle with a system
  line saying its turn did not finish, and terminates anything else with a named
  reason, `daemon-shutdown`, `detached`, `killed`, `restart-unresumable`. A
  hosted session never simply disappears.

  Hosting is OFF until a product states how a workspace floor is built
  (`DaemonConfig.hostedSessions`, composed by `composeHostedSessions`), because
  that statement is where the product's trust posture lives and the only posture
  a default could pick is no gate at all.

- **Approval decisions arrive when they happen (`watchApprovalUpdates`).**
  `control.approval_update` already carried every transition of every approval
  record the moment the broker wrote it, and nothing consumed it: the client
  raise seam re-read `approvals.list` every 750ms and surfaces' approval panels
  every 15s, so an ask raised on a phone could take fifteen seconds to reach the
  terminal that could answer it. `watchApprovalUpdates` subscribes to that
  channel narrowed to the `permissions` domain, and
  `createClientApprovalRaiser` takes a `subscribeApprovalUpdates` seam and
  prefers it, with one read immediately after subscribing, because a decision
  can land between the raise and the subscription and a push channel cannot
  deliver what happened before it opened. Polling remains a real fallback for a
  client with no stream seam wired or whose stream the daemon refused.

- **`SharedSessionKind` gains `hosted`**, so a daemon-hosted session appears in
  the shared spine's union list alongside every other session kind. The type, the
  wire schema, both route validators and the broker's own set move together, the
  way `acp` did.

- **The client seams themselves, not just the sockets they plug into
  (`platform/runtime/client`).** `client-services.ts` already held the COMPOSITION
  shape for a surface that runs its own loop and reaches a daemon for
  everything else, plus the two seam TYPES that shape depends on
  (`ApprovalRaiser`, `SessionContinuationDispatch`). What it did not hold was a
  single implementation of either, so both surface products wrote their own, and an audit of the split found the bill: two parallel implementations of one
  bounded daemon-start policy, three divergent shapes of one conversation-rewind
  port contract, a device-posture runtime bound in-process in one product while
  the daemon owned the grants ledger, and a permission ask that was visible only
  to the surface that raised it.

  Twelve modules now live here, each policy over one injected I/O shape, `DaemonVerbCaller`, two methods: `createClientApprovalRaiser` (raise on the
  daemon, prompt locally, first real answer wins, write the local decision
  back), `createDaemonConfigClient` and `createDaemonCredentialsClient`
  (daemon-owned writes refuse rather than landing in a file nothing reads; the
  reference and its value stay one verb apart from never), `createWireSessionDispatch`
  (the register-only inbound client), `createConversationRewindHost` (the surface
  half of the reverse call whose daemon half was already here),
  `createDevicesClient` + `createClientPhoneTool` (the tool follows the loop, the
  runtime follows the daemon), `createTasksClient` and the fleet union policy
  (local rows authoritative, daemon rows fill in, an act on a row you do not own
  refuses with a reason), `createSpineAdoptionSync` (idempotent per base URL,
  with the two products' activation timings as an option rather than a second
  implementation), and `autostartInstalledDaemon` (the union of the two products'
  bounded-start policies, including the attempt-counted wait that terminates
  under an injected no-op sleep).

  What deliberately did NOT move: resolving WHICH daemon a surface talks to.
  That is the consumer trust-boundary carve-out recorded beside the spine
  transports, and it stays with each product, which passes the resolved caller
  in.

- **Conversation-scope rewind, served by the surface that actually hosts the
  conversation.** Files rewind works from anywhere, because the workspace
  checkpoint store is the daemon's. The conversation half is answerable only by
  the process running the loop, and the port the daemon wired resolved a
  session's conversation out of an in-process map nothing outside the daemon
  could populate. So `rewind.plan` with scope `conversation` reported
  `available: true, messagesToDrop: 0` for every session hosted by a client, indistinguishable, to every reader, from a conversation already at the anchor.
  A confident wrong answer, which is the worst shape one can take.

  Five verbs, all ws-only, in a new route module
  (`routes/rewind-conversation-hosts.ts`) over a new broker
  (`platform/rewind/conversation-host-broker.ts`). A surface offers the
  conversation it is running with `rewind.conversation.host.register`, collects
  the questions the daemon puts to it with
  `rewind.conversation.requests.take` (optionally holding the call open until
  one arrives), and reports back with `rewind.conversation.requests.answer`.
  `rewind.conversation.host.release` withdraws the offer and
  `rewind.conversation.hosts.list` shows who is holding what, so "conversation
  rewind is unavailable for that session" is checkable rather than taken on
  trust.

  There is no cross-surface path, deliberately: only the process holding the
  messages can count or drop them, so anyone else's answer would be a guess.
  The shape mirrors the approval broker, the platform's existing reverse call, a request, a resolver beside it, a bounded deadline, and every outcome
  RESOLVING rather than rejecting so no caller is left holding a promise. It
  differs in delivery, because an approval waits on a person and a rewind ask is
  answered by a program in milliseconds while `rewind.plan` is waiting on it, so
  the host takes its work on its own connection instead of on an event stream.

  Nothing is persisted. A registration is a claim about a live process, worthless
  once either end may be gone, so it carries a lease the host renews by polling
  and an unrenewed one is dropped on the next access, bounded by time rather
  than by a sweep, with ceilings on hosts and on unanswered questions per host.

  `RewindConversationPreview` and `RewindConversationOutcome` gained an optional
  availability channel (`available`, `unavailableReason`), and
  `UnifiedRewindService` turns it into a plan/receipt warning. A port that omits
  it is treated as available exactly as before, so an in-process consumer that
  always holds its conversation is unaffected. `conversationRewindPort` on
  `GatewayVerbGroupDeps` is now the FALLBACK, consulted for sessions no surface
  has offered: a process holding the messages is a better authority on them than
  a store that merely might have them. A timed-out `rewind` reports that it
  could not be confirmed whether the surface truncated, and never that nothing
  was dropped, the one claim nobody in the daemon is in a position to make.

- **A route to a paired phone for a surface that does not host the device
  runtime.** The `devices.*` family could list paired nodes, list the durable
  grants and revoke them, and run the housekeeping sweep. It could not ask a
  phone for anything: `DeviceCapabilityService.request` was reachable only
  in-process, through the `phone` tool, so a client with no device posture
  runtime of its own had a grants surface it could read and a camera it could
  never open. Three verbs close that.

  `devices.capability.request` (POST `/api/devices/capability/request`,
  `write:remote`) takes a node id, a capability id, the capability's inputs, a
  required reason, and an optional shorter deadline, and returns the runtime's
  own outcome. It re-decides nothing: the durable-grant lookup, the confirmation
  prompt, the configuration gate, the capture retention and the disclosure all
  stay inside the runtime, which is the point, a second copy of the grant rule
  living at a route is a second copy that can disagree with the first. A refusal
  comes back as `ok: false` with the runtime's reason and a machine-readable
  code rather than an HTTP error, because a person declining to hand over their
  camera is an answer, not a fault.

  `devices.artifacts.list` and `devices.artifacts.read` (`read:remote`) are the
  capture half. The in-process tool read capture bytes straight off the daemon's
  disk, which a surface on another machine cannot do; `read` returns them
  base64-encoded, and the store re-hashes them against the digest recorded when
  the capture was taken, so a torn or half-written file is a 404 naming the
  mismatch rather than bytes presented as the picture that was taken.

  Two supporting changes in `platform/devices`. `DeviceCapabilityService.request`
  now accepts an optional `timeoutMs` that can only SHORTEN the configured
  device deadline (`resolveDeviceRequestTimeoutMs`, exported), a surface that
  stops waiting after ten seconds should not leave a phone working for sixty,
  and a caller that could extend it would be setting the posture from the wire.
  The prompt keeps the configured deadline either way, because the person
  answering it is not the caller. And the host half of the input check that
  `device-peer-work.ts` describes ("runs on the host before dispatch AND on the
  node") moved into `request` itself, ahead of the prompt, with a new
  `invalid-input` refusal: it used to live in the `phone` tool, so the verb path
  would have had no host-side check at all, and asking someone to approve a
  request that cannot run spends their attention on nothing.

- **A composition shape for a product that runs its own conversation loop and
  nothing else.** `RuntimeServices` is the daemon-grade graph: a hundred-odd
  required fields, several of them concretely-typed daemon furniture, the
  persisting `SharedSessionBroker`, the `GatewayMethodCatalog` that SERVES
  verbs, the watcher registry, channel delivery, automation, pairing tokens. A
  terminal or a chat surface could not type-check against it without
  constructing all of that, which is how both surface products ended up
  embedding a daemon they did not want.

  `ClientRuntimeServices` (`platform/runtime/client-services.ts`, exported from
  `platform/runtime` as `bootstrap.*`) is the other shape, built by
  `createClientRuntimeServices`. The rule applied to every field: it belongs
  there when the surface's own turn cannot run correctly without it in-process,
  and everything a daemon can answer over a verb is out. In: the agent graph and
  its tool-facing state, the model stack, permissions as a client (a manager, a
  rule store for approvals this surface remembers, and the raise seam that
  carries an ask to whoever prompts), config/secrets/services, the event
  bus/store/dispatch, hooks, plugins, MCP, the file cache and project index the
  file tools read, transcript persistence, and the session and memory spine
  CLIENTS. Out: the broker as a server, the gateway catalog, watchers, channels
  and delivery, automation, cluster, device posture, the knowledge/home-graph/
  code-index stores and their schedulers, voice and media, fleet aggregation,
  remote supervision, retention and snapshot schedulers, the memory governor.

  Two fields keep their `RuntimeServices` names but are typed as interfaces
  rather than concrete classes, which is what lets a surface stop owning the
  objects behind them. `sessionBroker` is now the inbound-dispatch seam
  (`SessionContinuationDispatch`, bind a continuation runner, nothing else): a
  surface still runs the loop, so it must be able to receive work for a session
  it hosts without owning a persisting register to do it, and `SharedSessionBroker`
  satisfies the seam unchanged, as does a wire-backed poller over
  `sessions.inputs.*`. `userPermissionRuleStore` is now `UserPermissionRuleAccess`
  (read the remembered rules, add one), the Pick `PermissionManager` already
  took, given a name, so a surface can remember its own approvals while the
  canonical store and its `permissions.rules.*` verbs stay with the daemon.

  Purely additive: `RuntimeServices` is unchanged, both consumer compile-pins
  against it still hold, and the daemon-grade graph still satisfies the shared
  part of the client shape field for field, `ClientRuntimeServicesFromHost`,
  pinned at compile time in `test/types/client-runtime-shape.ts`, so a helper
  typed against the narrow view accepts either composition.

- **One implementation of each piece both compositions build.** The pure-client
  factory is not a fork of `createRuntimeServices`: the parts they share moved
  into free functions that both now call, `resolveRuntimeFeatureFlags`
  (`runtime/feature-flag-composition.ts`, which owns the subtle "who owns the
  manager" rule: a caller's manager is used as-is, never re-loaded or
  double-bridged), `createProviderStack` (`runtime/provider-stack.ts`: the
  stores, the registry, the ONE live credential chain, the tool LLM and the
  optimizer bound to its flag and config mode), `createAgentGraph`
  (`runtime/agent-graph.ts`: the four objects plus the two post-construction
  links, conversation sink and cancellation source, that a hand-written second
  copy drops silently), and the permission set in
  `runtime/permissions/permission-composition.ts` (`createUserPermissionRuleStore`
  with its fail-safe init, `createPolicyRuntimeState`,
  `createBrokeredPermissionManager` carrying background-agent attribution, and
  `createApprovalDerivedHandlers` for the three handlers that must ride the same
  ask seam as a tool permission). `services.ts` calls all of them instead of
  spelling them out, and shrank by 61 lines doing it.

- **`credentials.set` / `credentials.delete`, writing a credential through the
  daemon.** `credentials.get` has been able to report which credentials are
  configured since config sharing shipped; nothing could ever SET one. Every
  product wrote secrets through an in-process `SecretsManager` against its own
  disk, which works exactly as long as the client and the daemon share a
  filesystem and produces the platform's oldest recurring failure the moment
  they do not: a token pasted into a settings modal reports success, lands in a
  store the daemon never reads, and the capability it configures stays dead with
  nothing anywhere reporting a problem.

  A write takes the same four steps as the plaintext credential sweep, for the
  same reason: derive the secret-store name from the config path
  (`daemonSecretKeyFor`, one derivation, platform-wide), store the value at the
  scope the ownership rules resolve (a daemon-needed credential lands in the
  daemon tier whichever surface sent it), read it BACK and compare, and only
  then replace the config value with its `goodvibes://secrets/goodvibes/<KEY>`
  reference. A read-back mismatch fails the call and leaves the setting exactly
  as it was, because a config key pointing at a reference that resolves to
  nothing reads as a configured-but-broken credential, worse than one that was
  never written. The response carries key names, the resolved scope and the
  reference now in config, and never the value or a value-derived fingerprint.
  A key whose value is not credential material is refused rather than turned
  into a reference (that is `config.set`'s job), and so is a value that is
  itself a `goodvibes://` reference.

  `admin` + `write:config` + `dangerous`, matching `config.set`: a credential
  write is a config write whose value happens to be secret, and it must not be
  reachable by a token granted only session access. Step-up rides the platform's
  existing rule rather than a new per-verb flag, these are mutating calls, so a
  call arriving over the relay with `relay.requireStepUpForMutations` on is
  refused without a fresh WebAuthn assertion by the same dispatch gate that
  already covers `config.set`. Handlers in
  `control-plane/routes/credentials-write.ts`; ws-only invoke verbs, so no
  advertised REST path is left unserved.

- **`approvals.raise`, a surface creating an ask in the shared broker.**
  `approvals.list/claim/approve/deny/cancel` could only ever act on asks the
  daemon's own in-process callers had raised, so a surface outside that process
  kept its own broker, prompted at its own terminal, and its asks were invisible
  to every other surface and to the daemon's attention machinery (web push, the
  fleet blocked-on-user signal).

  The verb returns the PENDING record immediately and does not block: an HTTP
  request parked across a person's attention span dies to any idle timeout
  between here and there, and the decision has a better channel. An identical
  in-flight ask (same session, tool and args) coalesces onto the existing record
 , one prompt, one decision, `coalesced: true`. Optional `timeoutMs` expires
  the ask (clamped to 12h); optional `waitMs` waits inline for callers that want
  one round trip (clamped to 60s) and reports `decided: false` with the record
  still pending when it runs out, never a decision nobody made. The daemon
  remains the single source of the applied result: a surface renders what the
  record says, not what it locally believes it asked for.

- **`control.approval_update` in the event catalog, the push that replaces
  polling.** The `approval-update` wire event has always been broadcast and
  domain-tagged `permissions`; it was never described in the catalog, so a
  client had to know it existed to subscribe to it. It is now a first-class
  event descriptor carrying the whole approval record, which is what makes
  `approvals.raise` usable: raise returns the record, and every transition of it
 , starting with the pending one, which IS the prompt, arrives on the existing
  `control.events.stream`.

- **A `config` runtime-event domain, emitting key-level change notices.**
  `ConfigManager.subscribe` is how live settings work inside a process, and it
  is in-process by construction. A `subscribeConfig` consumer in a client
  attached to a remote daemon therefore never fired: the value it was watching
  could change on the daemon and the client would keep running on whatever it
  read at startup. `CONFIG_KEY_CHANGED` carries the dotted key, its ownership
  scope (daemon/client/user) and the new value, except for a secret-bearing
  key, which travels by NAME ONLY, with `secret: true` and no `value` property
  at all (absent rather than nulled, so a subscriber cannot mistake a withheld
  credential for a cleared one). Wired at the composition root from
  `ConfigManager`'s existing per-key subscription
  (`runtime/config/emit-bridge.ts`), which also widens the external-file-edit
  diff: that reload walks the keys something subscribed to, so a key nobody
  watched was never compared.

- **`evaluateDaemonCompatibility`, the client's half of the build-floor
  handshake.** The daemon has published `X-Goodvibes-Client-Floor` on `/status`
  for a while. This is the reverse: a client declares the oldest daemon build it
  can work against and checks it against the version `/status` already returns,
  getting back a verdict whose refusal names both versions and the one action
  that fixes it, the same wording pattern the settings reader-floor refusal
  uses, because the verb that happened to 404 is the symptom and the version is
  the cause. A daemon whose version cannot be read is `unknown`, not `ok`. The
  floor is the consumer's, not the SDK's; consumers adopt it and state what they
  raised it for.

- **Five declarations that consumers were copying because they could not import
  them.** Each one was already implemented here and reachable by nothing: a
  consumer that needed the name wrote the name out again, and a hand copy of a
  contract it must stay assignable to is a copy that drifts silently.
  - `RemotePeerAuth` and `DistributedRuntimeRouteService`
    (`@goodvibes/engine/daemon-api/remote-routes`) were declared without the
    `export` keyword, so the daemon product mirrored the alias and all seventeen
    method signatures by hand to implement the service the facade injects.
  - `SharedSessionContinuationRunner` (`@goodvibes/engine/platform/platform/control-plane`)
    was the one member of `session-intents` the barrel did not re-export, beside
    nine of its siblings that were, so a client naming the seam it implements
    declared the runner structurally.
  - `ManagedServiceActionResult` (`@goodvibes/engine/platform/platform/daemon`) is the
    return type of the injectable `actionRunner`; a host supplying one has to
    name it, and only `ManagedServiceStatus` was on the barrel.
  - `createBrokeredPermissionManager` and `BrokeredPermissionManagerOptions`
    (`@goodvibes/engine/platform/platform/runtime/client-services`) join the two types
    that module already published. Three compositions broker their asks and all
    three need the same mapping from a background-agent attribution to the
    raise's `routeId`/`metadata`.

- **`OrchestratorUsageTotals`** (`@goodvibes/engine/platform/platform/core`) and
  **`TurnInjectionRecord`** (`@goodvibes/engine/platform/platform/agents`). Both were
  reachable as shapes and not as names: the usage totals were an inferred object
  literal on `Orchestrator.usage`, and the injection record was only the element
  type of `AgentRecord.turnInjections`. A caller that has to declare the type, folding usage across conversations, rendering one injection row, wrote the
  fields out again or derived them positionally from an array.

- **`resolveWebPort`** (`@goodvibes/engine/platform/platform/daemon`), beside the
  daemon host/port resolvers the barrel already publishes. Two products
  re-implemented the web endpoint's port coercion inline for their endpoint
  displays, because only the daemon-port half was reachable, so one binding was
  validated by this package and its neighbour by a transcription of what this
  package used to do before `resolveWebBinding` existed.

- **The tree-root and daemon-home resolution policy (`platform/config`,
  `goodvibes-home.ts`).** `resolveGoodVibesHome`, `resolveGoodVibesDaemonHome`,
  `resolveGoodVibesTreeDirectory`, `resolveGoodVibesHomeOwnership` and
  `hasOverriddenGoodVibesHome`. What `GOODVIBES_HOME` and
  `GOODVIBES_DAEMON_HOME` mean is a platform contract, not a per-product one:
  the terminal app and the daemon each carried a byte-identical copy, which is
  two places for one meaning to drift in, and the incident that produced the
  module was exactly one entry point disagreeing with another about which tree
  it was running out of.

- **Tolerant `provider:model` parsing (`platform/providers`,
  `provider-model.ts`).** `getProviderIdFromModel`,
  `getModelIdFromProviderModel` and `formatProviderModel`, for reading the
  configured `provider.model` value where it may be blank, bare or half-typed.
  `splitModelRegistryKey` next door stays the STRICT reader for a value already
  established as a registry key; the two now sit together with the line between
  them written down instead of one of them living in each product.

- **`getConfiguredProviderId` and `isEffectiveDangerMode`
  (`platform/config`).** The two config-derivation helpers the terminal app's
  barrel had that this one did not, so the barrel itself carries nothing a
  product cannot get here.

- **The prompted crash-restore mechanism (`platform/runtime`,
  `recovery-snapshot-apply.ts`): `applyRecoverySnapshot` and
  `confirmRecoveryRestore`.** Reading the recovery snapshot, checking what came
  back is actually a conversation, putting it on an injected conversation
  (`RestorableConversation`), folding in the journal tail, and reporting the
  restored count, beside the journal-replay seam it builds on. Three products
  run conversation loops now, and ask-then-retire and never-auto-load are
  behavioral contract rather than terminal idiom, so both are structural here:
  the entry point will not run without a confirmation token that only a user's
  answer produces, and retirement happens inside the same call that applies, so
  a caller cannot restore a snapshot and leave it on disk to be offered again.
  An adopting surface supplies the surface, the session id, a conversation with
  `resetAll`/`fromJSON`/`toJSON`/`title`/`getTitleSource`/`getMessageCount`
  (plus an optional `rebuildHistory`), a persist callback, and the answer to its
  own ask. The ask itself stays with the product.

- **The `sql.js` ambient declaration now ships (`./sql-js`).** `sql.js`
  publishes no types, and tsc treats an ambient declaration as an input it
  never emits, so this package's copy never reached dist and each consumer kept
  its own. `prepare:sdk` copies it into dist and the `./sql-js` export makes it
  reachable: a consumer writes
  `/// <reference types="@goodvibes/engine/platform/sql-js" />` once and has no
  declaration of its own to keep in step.

- **`DOMAINS`, `DOMAIN_READ_MATRIX`, `getAllowedReadsFor` and `DomainName`
  (`platform/runtime/store`).** The cross-domain read authorization the store's
  domain slices are governed by was written down, correctly parameterized, and
  exported from nothing, reachable only by a file inside the same directory. A
  rule no consumer can import is a rule each surface re-types by hand, which is
  the opposite of a single source of truth. It now leaves the barrel with the
  domain state factories it governs.

- **`channels.inbox.list` is callable, and its advertised path is served
  (`platform/control-plane/method-catalog-channels`, `daemon-api/gateway-rest-routes`).**
  It was the eighth and last of the channels route-reconcile debt: seven of
  those verbs got a store and handlers here, and this one kept `invokable:
  false` because its answer needs provider credentials and the synced mirror
  behind them, which live in a host and not in this SDK. Serving it meant
  building the aggregator, not adding a route, and a host has now built one, so
  the flag is off, `GET /api/channels/inbox` is in `GATEWAY_REST_ROUTES` beside
  its `channels.routing.*` / `channels.drafts.*` siblings, and the plain-REST
  call and the methodId invoke reach the same handler.

  Removing the flag did not move the lie: a build that composes no inbox
  attaches no handler and answers 501 `NOT_INVOKABLE` naming the missing
  composition step, which is the truthful answer for a process holding no
  mailbox, the same self-dispatch guard `runtime.metrics.get` rides.

  The descriptor's shape says what a mirror-backed answer has to say. Alongside
  `items` / `total` / `truncated` (unchanged, so an already-shipped reader keeps
  working) the output carries `hasMore` and an opaque `nextCursor` for paging,
  `cursor` kept as the freshness watermark you feed back as `since`, `partial`,
  and `providers`, one entry per provider the host knows about, on every call,
  including the ones that returned nothing. Its `state` distinguishes `ready`,
  `empty`, `unconfigured`, `error` and `pending`, because zero Slack items can
  mean "nothing arrived", "no token was ever set" or "Slack refused the last
  four polls", and a client acts differently on each. `partial` is true when a
  CONFIGURED provider's items are missing because its sync failed; an
  unconfigured provider never sets it, since nothing is missing from a provider
  nobody wired up. Input gains `cursor` beside `provider` / `limit` / `since`.
  `CHANNEL_INBOX_ITEM_SCHEMA` also names the triage overlay
  (`triageScore` / `triageLabel` / `triageTags`) it was already carrying, an
  item field a client receives and the schema does not name is the contract
  lying by omission.

### Fixed

- **A conversation the daemon dispatches to a surface now gets its answer back
  to the channel it came from (`sessions.inputs.deliver`, `platform/runtime/client/session-dispatch`).**
  When the daemon spawns a continuation itself, `SharedSessionBroker.bindAgent`
  pairs the agent with the input it was started for, announces the pairing, and
  the daemon's completion poll delivers the answer. None of that could happen
  for work the daemon handed to a client process: `createWireSessionDispatch`
  discarded the id its runner returned, so no pairing existed, and the
  completion poll only ever sees agents the daemon spawned itself, so no answer
  arrived either. A message from Telegram/Slack/ntfy could be received,
  answered on the surface, and heard by nobody.

  `sessions.inputs.deliver` now takes three optional fields, and the dispatcher
  reports both halves of the pairing over them: `agentId` with the collected
  acknowledgement ("this agent is answering this input"), which binds the reply
  through the same announcement path (`SharedSessionSurfaceReplyBinding` reason
  `continuation-runner`); then `answer` + `status` with the consumed
  acknowledgement, which writes the answer into the shared session and pushes it
  down the reply pipeline. The finish half needs the surface's own read of its
  agent register, the new `readAgentOutcome` option, with
  `readSurfaceAgentOutcome` as the mapping from an agent record. A host that
  supplies no reader keeps one acknowledgement and still names the agent, so the
  reply binds either way.

  The answer text is now one rule in one place (`platform/agents`:
  `renderAgentCompletionAnswer`), used by the daemon's completion poll and by a
  surface reporting a dispatched run, so an answer does not read differently
  depending on which process happened to execute it.

### Changed

- **BREAKING: no first-party OAuth client ids ship with the product
  (`platform/calendar`).** `OAuthProviderProfile` no longer carries
  `bundledClientId` or `placeholderClientId`, and the
  `GOOGLE_PLACEHOLDER_CLIENT_ID` / `MICROSOFT_PLACEHOLDER_CLIENT_ID` exports are
  gone. A profile now carries `clientIdConfigKey` and `clientSecretRefConfigKey`
 , the names of the config keys the OPERATOR's own registered app is read from
  (`calendar.google.clientId`, `calendar.microsoft.clientId`, and the
  `...clientSecretRef` keys beside them). `ResolvedClientConfig` replaces
  `usingBundledDefault` / `isPlaceholder` with `isConfigured` plus those two key
  names, so a refusal can quote the exact key without rebuilding the string.

  **Who is affected:** anyone reading `isPlaceholder` / `usingBundledDefault`, or
  importing the two placeholder constants, from
  `@goodvibes/engine/platform/platform/calendar`. **What changes for an operator:**
  nothing that was working stops working, the previous default was a
  placeholder string that could never authenticate. Connecting a calendar
  requires registering your own OAuth app with the provider and setting its
  client id; until then the flow refuses with `client-not-configured`, before any
  network call, naming the key to set. `CalendarConnector.resolveConfigFromSettings()`
  and `platform/calendar`'s `readCalendarClientOverrides` read those keys (and the
  client secret from the secret store under the derived name). See
  `docs/calendar-oauth-setup.md` for the provider-console walkthrough.
  `calendar.microsoft.clientId` joins the daemon-owned config paths, closing a
  split where Microsoft's client SECRET was daemon-owned while its client id was
  not, the daemon held half a credential and reported no account connected.

- **BREAKING: the `daemon.embedInProcess` setting is removed (`platform/config`,
  `platform/runtime`).** The key offered a choice no surface could act on: every
  product starts host services adopt-only, and the adoption policy answers
  adopt-only before it reads any embed preference, so a settings file with
  `embedInProcess: true` behaved exactly like one without it, while the
  schema-driven settings UI presented it as a live toggle carrying a "NOT
  RECOMMENDED" warning for a branch that could not run.

  A stored value is swept on load by a receipted migration
  (`migrateDaemonEmbedInProcessRemoval`), which rewrites the settings file once
  and files a one-line announce-once receipt naming the key, quoting the value it
  removed, and stating that nothing about how the daemon runs changes. No
  replacement setting is invented to receive the value.

  **The embed capability itself stays**, re-scoped to what it always really was:
  composition machinery. `startHostServices` takes `embedDaemonInProcess` in its
  options, for an embedder that owns the daemon's lifetime deliberately and for
  tests that need a real daemon without a detached child outliving the run. No
  settings key reaches it. **Who is affected:** a caller reading or writing
  `daemon.embedInProcess` through `ConfigManager`, or typing against
  `DaemonProcessConfig` / `ConfigKey`; the key is gone from all of them. An
  embedder that relied on the setting passes the option instead.

  `daemon.enabled` is unaffected and keeps a live meaning, now stated precisely
  in its schema description: whether THIS surface uses a daemon at all, adoption
  plus every daemon-backed feature gate, as distinct from how one is hosted. It
  does not control the daemon process, which runs regardless.

- **BREAKING: the daemon's identity home follows a redirected tree root
  (`platform/workspace`, `platform/owner-profile`, `platform/daemon`).**
  `resolveDaemonHomeDir` derived its default from `homedir()` directly, ignoring
  `GOODVIBES_HOME`. Since `GOODVIBES_HOME` relocates the tree root for
  everything else, settings, workspace state, every secret tier, a daemon
  started under a redirected root kept its identity files (auth users, operator
  tokens, daemon settings) in the REAL `~/.goodvibes/daemon`. An isolation
  boundary a process can walk out of is not a boundary. The resolver now derives
  from the platform's one tree-root resolution; precedence is unchanged in shape:
  an explicit `--daemon-home` first, then `GOODVIBES_DAEMON_HOME`, then
  `<tree root>/.goodvibes/daemon`. `resolveOwnerProfilePath` and
  `resolveDaemonCliPaths` had the same gap and are fixed with it.

  **Who is affected:** only a process running under a `GOODVIBES_HOME` redirect, test harnesses, sandboxes, and service units that set it. Such a daemon now
  reads and writes its identity under the redirect instead of under the real
  home; if it had identity state at the real path, point `GOODVIBES_DAEMON_HOME`
  at that path to keep using it. **A default install sees no change at all**:
  with no redirect set the tree root is the login home, which is exactly what
  `homedir()` returned.

- **Terminal-shell's public surface is gated
  (`packages/terminal-shell`, tooling).** `packages/terminal-shell` is the other
  package consumers import directly and nothing watched its exports, so a change
  to its public surface could reach a consumer with no review step in between. It
  now has both mechanisms the SDK has: an api-extractor rollup
  (`api-extractor.terminal-shell.json` with its own
  `packages/terminal-shell/tsconfig.api-extractor.json`, reporting to
  `etc/goodvibes-terminal-shell.api.md`) and coverage in
  `scripts/check-subpath-api-surface.ts`, which is now driven by a table of
  tracked packages rather than one hardcoded path and records
  `etc/subpath-api-surface-terminal-shell.json`. The subpath gate is what covers
  `./conformance` and `./terminal-output-guard`, which a rollup config cannot
  see. Both run inside `api:check`, so an unreviewed surface change fails
  `validate`.

- **The provider-health latency field says what it holds: a MAXIMUM, not a
  percentile (`platform/runtime/ui`).** `ProviderHealthEntry.p95LatencyMs` is
  now `maxLatencyMs` and `ProviderLatencyStats.p95Ms` is now `maxMs`. Both were
  populated from `record.stats.maxLatencyMs`, the largest observation, which
  the domain state has always documented as such, so every surface rendering a
  "p95" latency was showing the worst call it had ever seen under a label that
  claimed 95 percent of calls were at least that fast. The genuine computed
  percentiles elsewhere (diagnostics panels, the state inspector, the hotspot
  sampler) are untouched and keep their names.

- **`getConfiguredSystemPrompt` degrades instead of throwing.** An unreadable
  `provider.systemPromptFile` now reads back as "no configured system prompt"
  with a debug line, rather than propagating the read failure. The setting names
  a file the user may have moved or deleted, and a boot that dies over an
  optional preference strands the session. This is the behaviour the terminal
  app's copy already had; adopting it is what made deleting that copy safe.

- **Every node in the provider-health fallback chain reports its STORED registry
  key (`platform/runtime/ui/provider-health`, `platform/runtime/ui/model-picker`).**
  Node 0 read `modelState.registryKey` while nodes 1..N recomposed
  `${providerId}:${modelId}`, so one model was described by two different keys
  depending on whether it happened to be active or a fallback, and for any id
  that already carries a namespace (an OpenRouter `vendor/model`, a Bedrock-style
  id) the recomposed form matches nothing in the registry. `FallbackChainEntry`
  now carries `registryKey`, and both the visualizer and the model picker's
  position map read it.

- **`loadPlugin` takes three parameters and `PluginPathOptions` has no
  `entryDefault`.** Neither was read by anything: no caller passed a fourth
  argument and no reader consulted the option, so `manifest.main ?? 'index.js'`
  was already the whole rule.

- **The daemon updates itself from the daemon's own repository.** The shipped
  default of `update.releasesUrl` is now
  `https://github.com/mgd34msu/goodvibes-daemon/releases/latest`; it named the
  terminal app's repository because the daemon binary used to be built and
  released there. This one default is what carries an already-installed daemon
  onto the new release line without anyone touching the machine: the release
  asset names are unchanged (`goodvibes-daemon-<os>-<arch>`,
  `sqlite-vec-<os>-<arch>`) and the service unit's `ExecStart` is path-stable,
  so the running daemon's next hourly check resolves a tag from the new
  repository, downloads the same-named asset, and swaps itself in place. A user
  who explicitly wrote `update.releasesUrl` into their settings keeps their
  value, an override is an answer, and this default never re-derives over one.
- **A daemon update no longer replaces the terminal app binary beside it.**
  `resolveDaemonInstalledFiles` listed `goodvibes` in the same directory as
  cargo, which was right while one release carried both binaries. A
  daemon-repository release publishes no `goodvibes-<os>-<arch>` asset at all,
  so keeping it listed would have the daemon looking for a file that does not
  exist, and, if one ever appeared under that name, overwriting a product that
  updates itself from a different repository on a different version line. The
  daemon binary and the sqlite-vec addon beside it are still owned and still
  refreshed in one verified pass. The crash-loop rollback reads the same list,
  so it now restores exactly what the update it is undoing replaced.
- **`ApprovalBroker.raiseApproval`** returns both the record and the pending
  decision; `requestApproval` is now a thin wrapper over it that keeps the
  decision. The body moved to a free function in `approval-broker-raise.ts`
  (same convention as `session-broker.ts` → `session-broker-intent.ts`), which
  is also what kept that file under the source cap. Behaviour is unchanged
  including the persist-before-publish ordering, the rollback on a failed
  persist, and a local prompt running only for a record the call actually
  created.
- **The CI-watch verb group's construction** moved out of
  `routes/register-gateway-verb-groups.ts` into
  `routes/ci-watch-composition.ts` as a free function over the same deps object
 , the split that file's line budget required, with no behaviour change.
- **`platform/daemon`: `reportFatalBootFailure`, `writeFatalLine`,
  `writeExitingStdoutLine` are now exported.** Both the TUI and the agent
  carried an identical local mirror of this module because the 1.21.0
  exports map had no entry for it despite the compiled file shipping in the
  published tarball. The write loop now loops `writeSync` until every byte is
  accepted (adopted from the agent's copy) rather than issuing one call,
  because a large payload (e.g. `--help`/status-render output) can return a
  short count and truncate rather than merely silence.
- **`platform/daemon`: `createSafeHostServeFactory`, `createHostRequestFailureResponse`.**
  The port-conflict-honest `Bun.serve` wrapper, hoisted from the TUI's
  `daemon/safe-serve.ts` verbatim (it wraps only the request-handler
  callback; a bind-time failure like `EADDRINUSE` still propagates
  unchanged).
- **`platform/workspace`: `CheckpointSessionResolver`, `CheckpointSessionResolveContext` types are now exported from the top-level barrel.** Previously reachable only from the non-public `platform/workspace/checkpoint` subpath; both the TUI and the agent had structurally mirrored the resolver's shape by hand.
- **`platform/power`: `postPowerKeepAwakeSet`, `forwardKeepAwakeToAdoptedDaemon`.** The keep-awake-forward-to-adopted-daemon helper, unifying the TUI's and the agent's parallel implementations onto the agent's richer failure-classified version (the TUI's config-subscription and status-poll wiring stay consumer-local).
- **`platform/providers`: `buildFallbackModelDefinition`, `ensureConfiguredModelIsRoutable`.** The pre-catalog fallback-model registration, unified onto the TUI's version (family-aware context-window and reasoning-effort inference) rather than the agent's flat 128k/32k + fixed-level-set copy.
- **`platform/providers`: `createLaunchTolerantProviderRegistry`.** A `ProviderRegistry` construction that never throws over a missing provider API key at boot, hoisted unchanged from the agent (previously agent-only; the standalone daemon has the identical must-boot property).
- **`platform/runtime/session-spine`: `createSessionSpineRestTransport`, `postSessionSpineRegister`, `postSessionSpineClose`, `createSessionSpineRestProbe`, `createSessionSpineReceiptConsumer`, `extractSessionSpineReceipts`.** The version-tolerant raw-REST `SpineTransport`, unified onto the agent's superset (folds failures into `ok`/`offline`/`rejected`, a durable auth/route rejection no longer retries forever, plus a reachability probe and a daemon-receipt consumer).
- **`platform/runtime/memory-spine`: `createMemorySpineRestTransport`.** The full fifteen-verb REST `MemoryTransport`, unified onto the TUI's superset (implements `reviewQueue`/`vectorStats`/`doctor`, which the agent's copy left unwired, and reuses this platform's own `transport-http` helpers).

## [1.21.0] - 2026-07-30

Hardens the daemon's own lifecycle after a night it handled badly: the
auto-updater no longer rolls a healthy daemon backwards and tells the owner
when updates keep failing, a fatal boot error now says what is wrong on the
terminal instead of dying silently, an unreadable setting is skipped loudly
instead of killing the daemon or being silently ignored, state migrated by a
newer component names the version floor instead of crashing an older reader,
`--daemon-home` actually governs the daemon's state directory, and a compiled
daemon no longer dies at startup over an absent optional package.

### Changed

- **`zustand` moved from `optionalDependencies` to `dependencies`.** It backs
  `runtime/store/index.ts`, and a daemon without a runtime store is not a
  daemon, so declaring it optional was untrue, and the fix belongs in the
  manifest rather than in the import. Unlike every other package in this
  release's optional-dependency work, its import is left exactly as it was:
  making a synchronous store lazy would break every synchronous consumer to
  honour a declaration that was simply wrong. No real install changes, because
  a default `npm`/`bun install` has always installed optional dependencies; what
  changes is that an install which deliberately omits them now still gets the
  store. (The `tree-sitter-*` grammars stay declared optional and keep their
  static `with { type: 'file' }` asset imports, which exist so `bun build
  --compile` embeds the WASM; the build lane below is what makes that
  declaration honest.)

### Fixed

- **A compiled build now survives an optional package it is allowed to be
  without.** Making the SDK's imports dynamic fixed the RUNTIME half of the
  optional-dependency defect, but not the build: bun resolves a dynamic
  `import('pkg')` at bundle time exactly as it resolves a static one, so with
  the package absent `bun build …/daemon/cli.ts --compile` still failed with
  `Could not resolve: "jsdom"` and produced no binary at all. The lazy
  resolution never got the chance to govern.

  `@goodvibes/engine/toolchain`'s compile path (`lib/optional-externals.ts`,
  wired into `runBuildBinaries`) now screens every declared dependency of the
  building repo and of the SDK it bundles against what is actually installed:

  - a package declared **optional** and not installed is passed as
    `--external`, so bun leaves the specifier for runtime, the binary is
    produced, and the SDK's own unavailability report is what the operator
    sees;
  - a package declared **required** and not installed **fails the build**, by
    package name and by the manifest that asked for it. Externalising that one
    would trade a loud failure at build time for a binary that dies in the
    field, which is the exact trade this line of work exists to undo;
  - a package declared optional by one manifest and required by another is
    treated as required, the stricter declaration wins;
  - an optional package that IS installed is left alone and still gets bundled,
    so an ordinary build is unchanged, and a caller that supplies no manifests
    gets the argv it always got.

  `test/toolchain/build-binaries.test.ts` pins both the produced argv and the
  behaviour end to end: it screens a package name that resolves nowhere,
  compiles a fixture with the real `bun build --compile`, and runs the artifact
 , the binary exists, boots, and reports the package unavailable, against a
  control whose static import of the same name does not compile at all.

- **`test/daemon-isolation-guards.test.ts` no longer leaves scratch directories
  behind.** It created a throwaway home per harness and per compiled case and
  removed only the two holding the compiled binaries, **10 directories leaked
  per run**, measured, and the development host had accumulated roughly three
  thousand of them. Every directory now comes from one `scratchDir()` helper
  that records what it made, and a file-level cleanup removes exactly those.
  Deliberately a registry of paths rather than a prefix sweep of `tmpdir()`: a
  second copy of the suite may be running alongside, and a sweep would delete
  the directories it is still using.

- **A package the SDK says it can live without could stop the daemon from
  existing.** `packages/sdk/package.json` declares thirty packages under
  `optionalDependencies`. That declaration is a promise: an install that skipped
  them, or one where a build failed, still produces a working SDK, and the
  features that need them report themselves unavailable. A **static** import of
  such a package breaks the promise in both of the shapes that ship. Measured
  here with `packages/sdk/node_modules/jsdom` moved aside:

  - `bun build packages/sdk/src/platform/daemon/cli.ts --compile` failed with
    `error: Could not resolve: "jsdom"`. There was no daemon binary at all.
  - The same graph run from source died at **module init** with
    `Cannot find package 'jsdom'`, before `main()`, before the activity logger
    had a destination, and before `daemon/fatal-boot-report.ts` existed to
    report anything. One step earlier in boot than the mute-daemon failure
    above, and just as silent.

  `knowledge/html-readability.ts` was the entry point for this: the daemon
  reaches it through `knowledge/extractors.ts`. It now loads `jsdom` and
  `@mozilla/readability` through the new `utils/optional-dependency.ts` at the
  moment an extraction needs them, caches the outcome (including the failure)
  once per process, and returns `null` with a stated reason when they are
  absent; `extractKnowledgeArtifact` falls back to its lightweight HTML path and
  carries that reason as a warning, so a missing package never looks like an
  empty page. `extractReadableHtml` is now async as a result.

  The same treatment was applied to every other optional package the daemon
  graph reached statically and could be reached lazily: `jszip` (the Office
  extractors), `bplist-parser` (Safari bookmarks), `fuse.js` (the registry
  tool's fuzzy ranking, which now falls back to exact substring and says so in
  its result), `node-edge-tts` including its `dist/drm.js` subpath (the
  Microsoft voice provider), and `sqlite-vec` (resolved through `createRequire`
  rather than `await`, because the loader is called from synchronous store
  constructors, the same technique, for the same reason, as the `bun:sqlite`
  resolution in `knowledge/browser-history/readers.ts`).

  Seven more optional packages needed the module restructured rather than the
  import moved, because each was reached by building a client in a
  **constructor**, extending an **imported base class**, running a **class
  static**, or **re-exporting** a value, all of which run at module init:

  - `openai` (`providers/openai.ts`, `providers/openai-compat.ts`,
    `providers/lm-studio-helpers.ts`). The client is a memoised promise built on
    first use instead of in the constructor. Every method that uses it was
    already async, so no public signature moved; constructing a provider no
    longer needs the package, and the first call that does reports it by name
    through the provider-error path the caller already handles.
  - `@anthropic-ai/bedrock-sdk` (`providers/amazon-bedrock.ts`,
    `providers/amazon-bedrock-mantle.ts`), including its `core/auth.js` subpath
    for the SigV4 signer the control-plane model listing reuses.
    `AnthropicMessagesProviderOptions.createClient` may now return a promise, which
    the one caller, already inside an async retry body, awaits.
  - `@anthropic-ai/sdk` and `google-auth-library`
    (`providers/anthropic-vertex.ts`). `AnthropicVertexClient extends
    BaseAnthropic`, and a class cannot extend a dynamically imported base: the
    `extends` expression is evaluated when the declaration is. The class is now
    declared **inside** an async factory called once and memoised, so the
    declaration runs after the import resolves and every `new` still gets one
    class object.
  - `@agentclientprotocol/sdk` (`acp/host.ts`, `acp/agent.ts`,
    `acp/connection.ts`, `acp/protocol.ts`). A re-export cannot be lazy, `export { x } from 'pkg'` links the specifier exactly like an import, so
    `acp/protocol.ts` no longer re-exports `ndJsonStream`,
    `AgentSideConnection` and `PROTOCOL_VERSION`; the three consumers and the
    ACP test fixture take them off `loadAcpLibrary()` instead. Its type re-exports
    are untouched, because `export type` is erased. `serveAcpAgent` is async as
    a result, it cannot build a connection before the package resolves.
  - `simple-git` (`git/service.ts`, `agents/worktree.ts`,
    `workspace/checkpoint/side-git.ts`). The two constructor cases hold a
    memoised promise their already-async methods await, so each client is still
    built exactly once, with the `.env()` scoping the checkpoint runner depends
    on applied to it.
  - `graphql` (`knowledge/graphql.ts`, `knowledge/graphql-schema.ts`).
    `buildSchema` and `printSchema` ran in class-static initialisers; they are
    lazily-computed accessors now, cached after the first use. The
    `KnowledgeGraphqlService` constructor primes the package through the
    dynamic import a bundler follows, so a compiled binary has it in hand
    before any route reads `schemaText`, which the daemon-api route contract
    requires to stay a synchronous string.

  When any of these packages is absent the feature throws an error whose
  message is the same stated reason: the package name, that it is an optional
  dependency of `@goodvibes/engine/platform`, and that installing it enables the
  feature. Nothing returns empty or defaults silently.

  Two optional packages are deliberately NOT converted. `zustand` backs
  `runtime/store/index.ts`, which is synchronous and which a daemon cannot run
  without, the mismatch there is in the declaration, not the import.
  `web-tree-sitter` and the five `tree-sitter-*` grammars are
  `with { type: 'file' }` asset imports that exist precisely so
  `bun build --compile` embeds the WASM into the binary; a dynamic import would
  defeat the embedding that makes the feature work in a shipped artifact.

  Proven against a compiled artifact, because source cannot show it: under
  `bun` with a full node_modules tree a static import and a dynamic one behave
  identically. `test/optional-dependency-boot.test.ts` compiles both shapes with
  `bun build --compile --external <pkg>` and runs them from a directory where
  the packages do not resolve. `--external` rather than hiding a package, so the
  test never mutates this repository's node_modules underneath the suite running
  beside it. The static controls, one importing `jsdom`, one importing
  `graphql` and building a schema at module scope, exit 1 with **zero bytes on
  stdout**; they never reach their first statement. The lazy shapes exit 0, name
  every package they are missing, and still return an extraction.

  Measured on the real daemon binary, compiled from
  `platform/daemon/cli.ts` with the package left as a runtime specifier and run
  where it does not resolve, against a home holding an unparseable
  `daemon/settings.json`:

  - `openai`: before, exit 1 with 0 bytes on stdout and **99 bytes** on stderr
    saying only `Cannot find package 'openai'`. After, exit 1 with **1232
    bytes** naming the settings file, `could not be read as JSON`, and the parse
    error. The daemon booted and reported the thing that was actually wrong.
  - `@agentclientprotocol/sdk`: before, exit 1 with 0 bytes on stdout and **113
    bytes** saying only `Cannot find module '@agentclientprotocol/sdk'`. After,
    exit 1 with **1205 bytes** reporting the settings file.
  - All seven left external at once: the daemon still boots and still reaches
    its settings check.

- **Every shipped daemon to date has died mute on a fatal boot error. This is
  the release that makes them speak.** Measured against the released 1.27.0
  binary, in an isolated home, with an unparseable `daemon/settings.json`: exit
  code 1, **zero bytes on stdout, zero bytes on stderr, and no activity log
  written at all**. The operator's only signal was that everything had stopped.

  The cause was not output buffering and not a bypassed handler. The daemon
  entrypoint that ships reports a fatal boot failure to the activity **logger**
  and then exits, and at that point in boot the logger has no destination, so
  the line goes nowhere and no file descriptor is ever touched. A `logger.error`
  is not a disclosure.

  Every early-exit site in the daemon boot path now routes through
  `platform/daemon/fatal-boot-report.ts`, which writes **synchronously to file
  descriptor 2** (`writeSync(2, …)`) before anything else and before the exit:
  the fatal handler, the settings refusals, the crash-loop rollback notice, and
  the `--install-service` output. The descriptor is used rather than
  `process.stderr.write` because the latter is a replaceable property on a
  mutable global, goodvibes-tui really does replace it, to keep a rendered
  screen clean, and because a stream write issued immediately before
  `process.exit()` can still be in flight when the process stops existing.

  A settings refusal is now disclosed by the SDK **at the point of refusal**,
  so a host whose own fatal tail is silent still speaks. Proven against a
  compiled binary, not source: `test/daemon-isolation-guards.test.ts` builds the
  daemon fatal-boot path with `bun build --compile` and asserts bytes on stderr
  for an unparseable file, a safety-gate refusal, and a reader-floor refusal, alongside a control that pins the shape that shipped at zero bytes.

- **`--daemon-home` governed only half of what it names.** The flag (and
  `GOODVIBES_DAEMON_HOME`) names the daemon's own state directory, and four
  modules already resolved it that way, but `daemon/cli.ts` threaded it into
  the identity files only, while the `ConfigManager` derived its daemon config
  tier from `homedir()` regardless and the credential store was never told at
  all. A daemon pointed at another state directory therefore read the real
  home's daemon settings and the real home's daemon-scoped secrets, which is the
  second half of the isolation incident `runtime/secrets-composition.ts`
  records. The resolution moved to `platform/daemon/cli-paths.ts` (extracted so
  it can be tested at all, `cli.ts` ends in a top-level `void main()`, so
  importing it to check its path math would start a daemon), and the resolved
  home now reaches the daemon config tier and `SecretsManager`.

  Separately, `runtime/bootstrap-services.ts` passed the **user home** as
  `--daemon-home` when spawning a detached daemon, where every reader expects
  the state directory, so a spawned or serviced daemon filed `operator-tokens.json`
  and `daemon-settings.json` one level above where all of them look. On a normal
  machine the config half still landed correctly, because the user home is the
  default parent, which is exactly why this went unnoticed. It now passes the
  state directory, and the `GOODVIBES_DAEMON_HOME` it sets on the child matches.

- **A setting the daemon cannot ingest is now said out loud, and does not take
  the daemon with it.** A daemon read `calendar.google.clientSecretRef`, the
  `goodvibes://secrets/…` reference a newer component's credential sweep had
  written into the shared daemon settings file, and exited 1 with nothing on
  stderr, nothing in the journal, nothing anywhere. It crash-looped 77 times
  overnight and the owner found out by everything being dead.

  Settings ingestion now has one stated rule, in
  `platform/config/settings-ingestion.ts`, and the reader follows it for every
  settings file it reads (global surface, project surface, shared tier, daemon
  tier):

  - **Every failure names the FILE, the KEY and the REASON**, on stderr, where a
    service journal captures it, and in the activity log, before anything
    decides whether to carry on.
  - **The default is to quarantine the single unreadable key and keep serving.**
    It is dropped, the tier below it answers, and the notice says so. A daemon
    running one setting short, loudly, is recoverable; a daemon that will not
    start is not.
  - **A key whose fallback could permit MORE than the operator stored refuses
    instead**, the per-tool approval gates, `permissions.mode`,
    `permissions.engine`, and the whole `policy.` domain, declared in
    `SAFETY_GATE_CONFIG_PREFIXES` with the evidence for each. Deliberately not
    `danger.*`, `behavior.autoApprove`, `controlPlane.allowRemote/trustProxy` or
    `sandbox.enabled`: those ship as the restrictive value, so falling back to
    them can only ever close something.
  - **A whole file that will not parse is also a refusal**, because the reader
    cannot tell whether the unreadable bytes held a gate, but it now names the
    file and the parse error rather than dying with a bare exit code.

  Four failure modes that were previously **silent** are now announced:
  a value of the wrong shape on a known key (`controlPlane.port` set to a string
  became the live port, unvalidated); a section of the wrong type (a string where
  `controlPlane` belongs silently returned the daemon to port 3421); a key form a
  newer component wrote that this build does not know; and a credential key
  holding a reference that cannot be resolved. `ConfigManager.getIngestionQuarantine()`
  reports them all, and each is also filed as a startup receipt the daemon serves
  from `/status`.

- **A migration that rewrites shared settings records the reader version it
  requires, so an older reader reports the version gap instead of the symptom.**
  `~/.goodvibes/daemon/settings.json` is read by every component on a machine and
  they are not all the same version at once. The credential sweep and the
  daemon-owned config migration now leave a `$goodvibes.minReaderVersion` marker
  beside what they rewrote (`platform/config/settings-reader-floor.ts`). A reader
  below the floor says exactly that, *"settings were migrated by a newer
  component; this daemon (X) is older than the floor (Y), update it"*, checked
  before any key is ingested, so the version gap is reported rather than whichever
  key happened to be shaped in a way the reader could not parse. The marker never
  reaches the resolved config, a floor is never lowered, and a floor that cannot be
  written never undoes a migration that already succeeded.

## [1.20.0] - 2026-07-30

The daemon now raises the dates that matter on its own, pushes occasion nudges
over Telegram and into the agent conversation, and heals a route binding whose
session is unusable instead of dropping messages against it. The wake word
becomes fully usable: audio capture on every surface, a noise-suppression
stage, our own speech gate, and the model installed with the product. A sweep
of the whole configuration surface made every previously inert key govern what
its description says, in every consumer.

### Added

- **`voice.wake.vadThreshold` screens frames now, with our own model, the second
  row that named a stage nothing ran.** It refused at any value above 0 because no
  voice-activity model was pinned. There is one now, and it is ours, trained by
  us: a **speech/non-speech head over the SAME 96-dimension embedding the wake
  classifier consumes**, so it adds one inference of **0.025 ms per 80 ms frame**
  and no extra front-end pass, and provisions with artifacts the surface already
  downloads. 15.9 kB, 3,713 parameters, Apache-2.0, onnx and tflite twins pinned
  by byte count and sha256 in `WAKE_VAD_MODEL` beside the wake classifier.

  - **A withheld frame reaches no classifier.** Below the threshold the frame is
    kept out of the 2.4 MB classifier entirely, and it breaks any run of
    above-threshold frames in progress, patience counts CONSECUTIVE scored
    frames, while leaving the cooldown alone, so withholding cannot let one
    utterance fire twice.
  - **Measured on 106,390 held-out frames** (44,286 speech) from recordings
    disjoint from training by file and by speaker: at the recommended 0.30 it
    passes **96.0 % of speech frames** and withholds **95.7 % of non-speech**
    ones. The manifest carries the whole threshold table so a surface can say what
    a chosen value does instead of guessing. On the two individual held-out
    recordings replayed by the test suite, 0 % of the noise recording's frames
    pass and 95.8 % of the speech recording's do.
  - **Trained on the same commercially-clean corpora class as the wake model**, LibriSpeech train-clean-100 and MUSAN speech against MUSAN noise and music,
    with per-file gain randomisation and half the speech mixed with noise at
    0–18 dB SNR, because a head trained on loud clean speech would learn "loud"
    and gate the case the detector most has to survive. Attribution travels in
    `goodvibes-vad-1.0.0.NOTICE.txt`, pinned and checksummed like every other
    asset.
  - **The twins decide identically**: 1.8e-07 (onnx vs Keras) and 5.4e-07 (tflite
    vs Keras) over 2,000 frames, zero gating decisions changed at 0.2, 0.3 or 0.5.
  - **`voice.wake.vadThreshold` still ships at 0**, the gate off, the
    configuration that has been exercised, and a gate can only ever cost a
    detection. 0.30 is the measured operating point to set when turning it on.
  - **Provisioned with the wake models, reported separately.**
    `voice.wake.provision` fetches the gate and its NOTICE beside the classifier;
    `voice.wake.status` reports them as `vad` / `vadNotice` / `vadReady`, which is
    NOT folded into `ready`, because the detector runs without the gate and
    folding it in would make every existing installation look broken until it
    re-provisioned. The recovery sweeper reaps a gate that fails verification and
    an unpinned gate version, like any other pinned artifact, and
    `voice.wake.model` serves the gate's bytes to a browser tab
    (`component: "vad"`), which cannot fetch the release asset itself.
  - **A gate that fails passes frames through and says so** (`WakeFrameResult.vad`
    carries `failed`), because gating on failure silently turns the wake word off
   , indistinguishable to a user from a microphone that stopped working. A
    surface that has not loaded the gate still refuses any threshold above 0
    rather than leaving frames unscreened while the row claims otherwise.

- **`voice.wake.noiseSuppression: "speex"` filters audio now, on every surface, the value that refused everywhere is a filter that runs.** The row shipped with
  two values and one of them named a stage nothing applied, so selecting it
  stopped the detector with a written reason rather than pretending. The filter is
  now **SpeexDSP 1.2.1's preprocessor, compiled to WebAssembly and carried in the
  package**: 53,678 bytes, sha256
  `4829d9fa97e648ab9c45e9a685adba7bd762a4f948ec499c59b073bd03cce2bb`, imports
  nothing at all. Nothing to install, nothing to provision, no per-host library, which is what makes the setting honest, because there is no state in which the
  filter is configured but not running.

  - **One application point, so no consumer can be missed.**
    `createNoiseSuppressingOpener` wraps whatever a host opens, and both
    consumers wrap the opener they are handed: the classifier scores filtered
    frames, the utterance recorded after a wake is filtered, the pre-roll from
    before the wake fired is filtered, and push-to-talk voice input is filtered.
    A host passes the same plain opener it always did, no surface wiring
    changed. Wrapping is idempotent (the wrapper asks the opener underneath it
    for `none`), so a host that also wraps its own opener filters once.
  - **Measured on signal, not smoke-tested.** Against a 1 kHz tone gated on and
    off under white noise: **noise floor down 13.20 dB, SNR up 12.83 dB, tone
    correlation 0.9990**, the floor falls by about the 15 dB the filter is asked
    for while the tone survives. Asserted numerically in
    `test/voice-noise-suppression.test.ts`, which also asserts that `none` is a
    true passthrough: the same frame objects, so the byte path with suppression
    off is exactly the path that shipped.
  - **Cost: 0.100 ms per 80 ms frame** (p95 0.112 ms), 0.13 % of one core,
    beside the detector's own 3.46 ms. Frames are filtered in 20 ms blocks
    through one continuous state, because the suppressor estimates its noise
    floor over a window twice the block length and an 80 ms block would track a
    room four times more slowly than SpeexDSP is tuned for.
  - **Denoise only, stated in the build.** No echo canceller is compiled in, and
    automatic gain control (which would move the loudness the classifier was
    trained against), the voice-activity gate and the dereverb stage are disabled
    explicitly rather than left at upstream defaults, so a default that moves
    upstream cannot silently change what the setting does.
    `voice.wake.vadThreshold` still has no model behind it and still refuses.
  - **BSD-3-Clause, with the notice carried.** SpeexDSP requires its copyright
    notice, conditions and disclaimer to be reproduced with binary
    redistribution, and the embedded base64 is binary redistribution:
    `native/speexdsp-wasm/NOTICE.txt` is that reproduction, the upstream license
    is beside it verbatim, and `SPEEXDSP_PREPROCESS` points at both. Nothing in
    the chain is NonCommercial, ShareAlike or NoDerivatives. The upstream archive
    is pinned by sha256 and the toolchain by version, and
    `bun scripts/build-speexdsp-wasm.ts` rebuilds the artifact from them
    (`--check` re-verifies the committed one without a compiler).
  - **A surface that genuinely cannot run it still says so.** The blocker did not
    go away, it narrowed: a runtime with no `WebAssembly`, or a surface that
    declares it does not apply the stage, refuses with that reason instead of
    capturing unfiltered audio. So does a filter that fails mid-stream, the
    stream stops rather than passing half-filtered frames on.

- **The wake-word model ships with the installation, so a fresh machine can
  actually use the wake word.** Everything needed to detect the phrase was
  already here and provisioning was reachable only by asking for it, typing
  `/voice wake setup` or calling `voice.wake.provision`, which made the ordinary
  outcome of installing goodvibes a feature that could not start, waiting on a
  download most people would never go and find.

  - `platform/voice/wake/install-provision.ts` is the policy, and three seams
    call it: an installer, a package postinstall, and every daemon boot
    (`startWakeBootProvisioning`, which also finally starts the recovery sweeper
    that `recovery.ts` had been exporting with no caller). `ensureProvisioned()`
    on the wake setup service routes a boot attempt through the SAME single
    flight as a user-triggered provision, so the two join one download.
  - **A failed download never fails an installation.** No path throws, not an
    absent network, not DNS, not a proxy serving HTML, not an unwritable home
    directory, not a provisioner that itself threw. A failure degrades to exactly
    the previous behaviour: status reports `not-provisioned` **by content**, and
    the recovery command still works. It says so once, in one line of prose that
    names what happened and how to retry, and the next boot tries again.
  - **It reaps before it retries.** Each attempt sweeps first, so an attempt
    killed mid-download leaves no partial and no torn file to be re-inspected
    forever, which is what makes the boot retry converge.
  - **Turning the feature on still downloads nothing.** `voice.wake.enabled`
    moving to `true` reads the artifacts and refuses honestly when they are
    missing, naming the recovery command. Installing and booting are the
    sanctioned acts; a switch is not one.
  - `GOODVIBES_SKIP_WAKE_MODEL_DOWNLOAD=1` installs without the model, and says
    so in the same one line, so opting out never looks like a silent failure.

- **Every attribution NOTICE travels with the artifact it attributes.** Three
  redistributable artifacts come out of this tree, our classifier, Google's
  Apache-2.0 `speech_embedding` build, and the speech gate above, and only the
  classifier's NOTICE was ever fetched. The front end's was pinned in the
  manifest, never downloaded, never served, and not counted in the reported
  download size, while the daemon handed the embedding's bytes to browsers over
  the same chunk path it uses for the classifier's. All three are now fetched
  (`embedding-notice` and `vad-notice` are components of the provisioning plan,
  each fetched immediately after the artifact it attributes so a network that
  drops part-way never leaves bytes on disk with no attribution beside them), all
  three are served (`voice.wake.model.get` gains `component=embedding-notice`,
  `component=vad` and `component=vad-notice`), and all three are reported
  (`WakeProvisionStatus.embeddingNotice` / `vadNotice`,
  `WakeProvisionResult.embeddingNoticePath`). The classifier's and the front end's
  count toward `ready`, an artifact whose attribution is not on disk is not one
  this tree may hand to anything, and the gate's is held to the same rule inside
  `vadReady`, which is where the gate itself is reported. `downloadBytes` now
  comes from the manifest's own `wakeWordProvisionBytes` +
  `wakeWordFrontEndProvisionBytes` + `wakeVadProvisionBytes` rather than a
  hand-written field sum, which is how the omission happened.

- **Both pinned formats of the classifier are provisioned and served.** The
  `.tflite` twin was pinned, counted in every reported download size, and never
  fetched, so `voice.wake.status` quoted a 6.1 MB download for a 3.7 MB one, and
  `voice.wake.model.get` could not serve a format it did not have. It is fetched
  now (last, after everything the detector needs and after the speech gate, so a
  partial network still leaves a working detector) and is a `component=tflite`
  chunk read. It does not gate readiness: `WakeProvisionStatus.ready` still covers
  what the detector loads, with the twin reported separately as `mobileClassifier`
  / `mobileFormatReady`, because a host that missed only the twin is a host that
  detects.

- **Audio capture, as a capability the whole voice stack shares, so the wake
  word actually listens and the terminal can finally talk to speech-to-text.**
  The detector shipped complete and unused: twenty-five `voice.wake.*` rows, a
  pinned classifier, a front end computed in code, and nothing anywhere that
  opened a microphone. Capture now exists in
  `platform/voice/capture`, and it is deliberately NOT a wake-word detail, two
  consumers share one device path.

  - **A wake starts a capture session, it does not end one.** On a confirmed
    detection the same stream switches to recording the utterance that follows,
    seeded with the pre-roll from before the wake fired, and ends on
    `voice.wake.silenceStopMs` or at `voice.wake.captureMaxSeconds`. Re-opening
    the device at that moment would drop the front of the sentence and race
    whatever still holds it, which is the whole reason push-to-talk and wake
    detection cannot be separate stacks.
  - **Push-to-talk voice input is the other consumer**, and it is what the
    terminal never had: whisper was provisioned there and transcribed on
    request, while nothing on that surface had ever captured a sample.
    `PushToTalkSession` is the shared state machine, asking for the device is
    its own visible phase, and the device is released on every path out,
    including the failing ones.
  - **The recorder argv was checked against the real tools.** Most
    consequentially, `pw-record` is given `--container raw`: without it the
    stream carries a container header before the samples, byte-misaligning
    everything downstream, which does not fail, it just never detects. `sox`
    cannot select a device from its arguments at all, so the resolved command
    reports that instead of quietly ignoring `voice.wake.inputDevice`, and a
    recorder named explicitly and not installed is reported rather than silently
    swapped for another one, because pinning it was the point.
  - **Frames carry int16 magnitudes as floats**, the scale the classifier was
    trained on. Normalised −1..1 audio scores near zero forever and looks
    exactly like a microphone that is picking nothing up, so the frame contract
    says so in writing and `AudioFrameSlicer` re-cuts a recorder's ragged pipe
    reads into exact frames, carrying the remainder rather than dropping or
    padding it.
  - **`resolveWakeRuntimeSettings` is the one place every row becomes
    behaviour**, and the keys it reads are asserted against the schema in both
    directions, a row nothing reads is a row that configures nothing, which is
    precisely the state this change found. Rows that cannot take effect are
    reported as blockers (the detector does not start) or limitations (it runs,
    with that row not in force), each with a written reason.
  - **Three new verbs on the existing voice-setup group**:
    `voice.wake.status` (content-verified state of the pinned artifacts),
    `voice.wake.provision` (explicit, single-flight, ~3.7 MB) and
    `voice.wake.model`. The last exists because a browser tab cannot fetch the
    pinned assets itself, they answer with no CORS header, so it reads them
    from the daemon in bounded chunks, each restating the pinned sha256, and
    verifies the file it reassembled before creating a session.


- **Occasions and plans, the daemon raises important dates on its own, before
  they matter.** A new `## Important dates` section and a new `## Plans` section
  in the owner profile hold the owner's own declarations, as prose lines they can hand-edit
  and that nothing rewrites. The daemon reads them, works out which are entering
  their lead window, batches them into one message, and delivers it, with the
  answer remembered so it does not keep asking, and remembered only until the
  date passes, because birthdays are annual. See `docs/occasions.md`.

  - **The kind is the owner's, and is never inferred.** `gift-giving`, `remember-only`
    or `neither`, chosen in the same interaction that confirms the date.
    `occasions.confirm` refuses without one: no rule that reads a label tells a
    birthday from a death anniversary, and a cheerful "you'll probably want to
    sort something" against the wrong one would be genuinely bad.
  - **A nudge names the occasion and the person and never the date.** Not the
    date string and not a day count either, "in ten days" is the date with
    arithmetic applied. Proximity is a word chosen from a count that never
    leaves the composer, so a reminder delivered to Telegram cannot put a family
    member's birth date into a message channel.
  - **Telegram and the agent. Never the TUI**, which is refused as a
    destination structurally rather than left unconfigured. The TUI is a
    get-work-done interface and life admin does not belong in it.
    `occasions.nudgeChannel` takes a comma-separated list, so `telegram`,
    `agent` and `telegram,agent` all mean what they say, and each entry may
    carry an address (`telegram:12345,agent`). Telegram alone is the shipped
    default, so nudges push without being configured first; setting the key to
    empty makes the feature pull-only. Each destination is pushed on its own, so
    a broken credential on one cannot silence the other, and the sweep reports
    per destination which landed and which did not.
  - **The push and the pull cannot say the same thing twice.** The agent both
    receives pushes and pulls what is outstanding at a turn boundary, and both
    read the same open item: a push that lands on the agent stamps the item, and
    while the agent is a push destination `occasions.pending` leaves stamped
    items out. An item no push has ever landed there carries no stamp, so a
    missing sender or a failed send still leaves the pull as the way that nudge
    gets raised.
  - **Nothing unresolved is ever dropped.** One open-item mechanism behind all
    three cases: an unanswered nudge continues on its own rhythm, a "later"
    comes back roughly halfway to the date, a conflict between two declared
    dates is re-raised until the owner settles it, and a gift interview they
    walked away from resumes at the question they did not answer.
  - **A yes opens a short interview, not a shopping trip.** Three questions that
    guide the owner to their own idea, opened from what their profile already
    says about the person, recording what they landed on so year three is not steered by year
    one. It never recommends anything.
  - **The machine's bookkeeping stays out of the owner's file.** Answers, gift history,
    open items, interviews and calendar mirror records live in a separate
    machine-owned store that is bounded, validated record by record, reaped on
    schedule, swept, and discloses what it holds through `occasions.state`.
    Every write is ordered.
  - **The calendar is a mirror, never a source.** Occasions can be written out
    to a calendar and are then left to the calendar's own reminder; nothing is
    ever read back the other way, and deleting a calendar entry cannot remove an
    occasion.
  - **It runs on its own.** A repeating pass in the daemon looks for dates
    entering their window; the interval is a live setting and the pass is
    strictly serial, so a slow one delays the next rather than delivering the
    same batch twice, and a failing one re-arms rather than ending the loop.
  - Sixteen `occasions.*` control-plane verbs and twelve `occasions.*` settings,
    all daemon-owned. Every operation a surface needs is a verb; nothing a
    surface renders has to be computed there.

- **The agent is a delivery destination, not only a place that asks.** `agent`
  is now a channel delivery surface kind, and every `ChannelDeliveryRouter`
  carries a strategy for it. The SDK owns the destination and the message
  contract; the agent product supplies the callable that lands the message in its
  conversation, registered through `router.agentDelivery.register(sender)` and
  removable through the undo it returns. A second registration is refused unless
  the takeover is explicit, and a push that arrives before the product has
  registered fails saying exactly that instead of looking like an unknown
  surface. New exports from `@goodvibes/engine/platform/platform/channels`:
  `AgentDeliveryRegistry`, `createAgentDeliveryStrategy`,
  `AGENT_DELIVERY_STRATEGY_ID`, `CHANNEL_DELIVERY_SURFACE_KINDS`, and the
  `AgentConversationSender` / `AgentConversationMessage` types. Route bindings
  are unchanged and still transport-only: nothing dials into an agent
  conversation, so `agent` is a destination that can be sent to, never a route
  that can be bound.

- **The paired-device posture is a platform contract, so every daemon host
  honours the `device.*` settings.** The mapping from those settings to the
  policy the stores and the capability service enforce, the peer/approval wiring
  around them, and the `phone` tool itself now live in `platform/devices`:
  `readDeviceCapabilityPolicy` / `readDeviceGrantPolicy` /
  `readDeviceArtifactPolicy` / `readDeviceSweepIntervalMs`,
  `createDevicePostureRuntime` (transport, approval bridge and config reader are
  the only seams a host supplies), and `createDevicePhoneTool` /
  `registerDevicePhoneTool`. Written in one consumer, those eleven keys were dark
  in every other host, including the terminal app's daemon.

  - **Every policy is now read live rather than frozen at construction.**
    `DeviceCapabilityService`, `DeviceGrantStore` and `DeviceCaptureArtifactStore`
    accept a resolver as well as a fixed partial, and `DeviceHousekeeper.start`
    accepts a cadence resolver and re-arms its timer after a sweep when the
    cadence changed. A `device.*` change governs the next request, the next
    grant, and the next sweep without a restart, the liveness
    `device.nodes.maxPaired` already had at the pairing path.
  - **A broken value reads as the stock posture, never a wider one.** A number
    that is not finite or not positive, or an enum value outside its list, falls
    back to the shipped default instead of being passed through.

### Changed

- **`voice.wake.enabled` no longer lies, in either direction.** The
  `wake-word-detection` registry entry's `notOperable` declaration is gone,
  removed in the same change that wired capture up as its own comment required,
  so the feature gate now follows the setting instead of refusing it outright.
  Every settings description was rewritten to say what is true PER SURFACE
  rather than that the feature does nothing: the terminal and the agent capture
  through a recorder subprocess (the terminal on by default), a browser tab
  captures through `getUserMedia` and is opted in per origin, and the rows that
  remain limited name their own limit, `voice.wake.vadThreshold` above 0
  refuses to start because no VAD model is pinned to screen frames with, and a
  browser tab has no filesystem for `voice.wake.retainAudio` or a local
  `voice.wake.activationSoundPath`.
- **The wake engine takes its warning sink from the host**, alongside the
  inference session it already took. It imported the platform logger, which
  writes files and therefore imports `node:fs`, enough to make the engine
  unbundleable for the browser tab it claims to run in, which nothing had
  exercised. A new `platform/voice/wake/runtime` subpath exports the
  runtime-neutral half of the module (front end, engine, rules, settings,
  listener) so a tab can import it without pulling provisioning's filesystem
  code in behind it.

### Fixed

- **Setting the occasions nudge channel to `agent` configured nothing at all.**
  The owner's ruling was that a nudge pushes to Telegram **and** the agent, but
  the agent was missing from the delivery surface vocabulary, so the router had
  no strategy that could claim the target and every push addressed to it was
  refused as an unsupported surface, silently, from the operator's point of
  view, because the setting accepted the value happily. The agent is now a real
  push destination (see above), `occasions.nudgeChannel` accepts one channel or
  a list of them, and every value it accepts reaches somewhere or reports why it
  did not.

- **The recovery sweeper no longer deletes an artifact the provisioner just
  verified.** Its pinned-filename sets listed the classifier's `.onnx` and NOTICE
  and the front end's `.onnx`, but not the `.tflite` and not the front end's
  NOTICE, so once either was provisioned every hourly sweep would have reaped it
  as an unpinned version, forever. Both directories now carry an explicit
  name-by-name set covering everything the provisioner writes, and a torn copy of
  either is reaped for failing verification (so the next provision refetches it)
  rather than for being an unpinned version.

- **A route binding is now a hint, validated every time it is used, a channel
  can no longer be stranded by a stale one.** A persisted binding whose session
  is closed, missing, corrupt, or not serviceable from this node is healed at
  the resolve seam per its own `sessionPolicy` (a `create-or-bind` binding rolls
  over to a fresh session) instead of throwing `Session is closed` at the
  ingress forever. This is surface-agnostic, it applies to every channel-bound
  adapter, not just the one it was observed on (Telegram messages were being
  dropped permanently against a session closed days earlier). When a rollover
  happens, the broker says so on the channel in one line, so a fresh
  conversation reads as a comprehensible reset rather than silent amnesia.
  Direct HTTP callers that name a `sessionId` themselves still get their 409, healing applies only where no client exists to react.
- **A failed inbound owner message is an incident, not a log line.** The first
  failure to process an inbound message marks the channel degraded in channel
  health with the real reason and notifies the owner through a channel that
  still works, rate-limited, so the first failure pings, repeats within the
  window do not, and recovery notes itself once. Skipping past a poison update
  stays (a wedged cursor is worse) but is now loud, never a debug-log whisper.
- **Eight settings that described behaviour their value could never reach are now
  wired.** Each had a schema row, a validated default and a user-facing
  description, and a read chain that ended nowhere, so the key configured
  nothing and the coverage read as complete because the schema half was thorough.
  Every one is now read on a live path, at both of its positions.

  - **`runtime.eventBus.maxListeners`** reached no bus. `RuntimeEventBus` took the
    cap only as a constructor option and all three SDK construction sites passed
    none, so the cap was always 100 no matter what the key said. The hosts that
    own the config now point the module default at it at startup, the same shape
    `configureActivityLogger` already uses, which covers buses built by
    components that hold no ConfigManager, and an explicit constructor option
    still wins.
  - **`telemetry.decisionOtlpEnabled` / `decisionOtlpEndpoint` /
    `decisionOtlpSignal`** described an export the SDK could not perform: the
    exporter was complete, attribute mapping, spans, logs, the POST, the
    off-by-default guards, and called from nowhere. The permission layer now
    hands each decision it records to it, fire-and-forget, so an unreachable
    collector cannot stall a tool call. Still off by default, still export-only.
  - **`telemetry.otelMode`** made no difference at any of its three values. Its
    two feature gates were read only inside `createTelemetryProvider`, which had
    no callers, and the live meter was built without reference to either, so
    'off', 'in-process' and 'remote-export' all produced no spans. The composed
    runtime now builds its telemetry through the provider and installs the
    tracer, so 'in-process' records provider-call spans and 'remote-export'
    additionally ships them to the collector named by the OpenTelemetry standard
    environment variables. Selecting remote-export with no collector configured
    says so once rather than quietly behaving like the mode below it. The key's
    description said the export was OTLP/gRPC; the exporter has always spoken
    OTLP/HTTP JSON, and the description, the config type's doc comment and the
    `otel-remote-export` capability blurb now say so and name where the endpoint
    comes from.
  - **`cache.enabled`** did not stop prompt caching. The Anthropic provider built
    its cache context unconditionally, so 'false' still placed breakpoints and
    still paid cache writes. False now places none, off means off, not a shorter
    TTL. **`cache.stableTtl`** fed a `configuredTtl` field no caller populated, so
    its '5m' position produced the same 1h breakpoints as its '1h' one; the value
    now reaches the stable-content breakpoint. Both read per request, like their
    two live siblings.
  - **`watchers.recoveryWindowMinutes`** had no reader at all. It now bounds the
    missed-event catch-up a restart performs: a watcher restored inside the window
    runs immediately and picks up what it missed, rather than waiting out a full
    interval on top of however long the process was down; one restored outside it
    waits for its normal tick, and the skipped catch-up is stated rather than left
    to be inferred from a hole in the heartbeats.
  - **`web.staticAssetsDir`** was ignored by the daemon that serves static files;
    only `controlPlane.webui.bundleDir` was read. The precedence is now explicit
    in both descriptions: the specific `controlPlane.webui.bundleDir` wins when it
    names a directory, and `web.staticAssetsDir` supplies the directory when it is
    empty, so a host that puts its bundle where the build does needs only
    `controlPlane.webui.serve`. Neither directory key turns serving on by itself.
  - **`surfaces.email.imap.secure`** was never read: the surface config reader
    translated its SMTP twin and skipped it, and every IMAP connection went
    through the implicit-TLS factory unconditionally. False now selects a plain
    IMAP connection, exactly as the key describes, on both the mailbox service and
    the inbound-mail poller. The default TLS path is unchanged, and a transport
    with no plaintext factory is refused by name rather than quietly upgraded.

- **`runtime.unifiedTasks` claimed off; the shipped behavior was always on.**
  The key's recorded default was `false` and the `unified-runtime-task` flag's
  `defaultState` was `disabled`, but every consumer composition root built its
  task manager without a feature-flag manager at all, and the gate underneath
  is permissive with none wired, so the setting never actually governed
  anything, and task tracking (including the `/tasks` command and operator
  interventions) has always run regardless of this key. The default now
  records the truth (`true`/`enabled`) instead of a value the software never
  actually honored, so consumers can wire the flag manager and have `false`
  genuinely turn the runtime task manager off, with zero behavior change for
  any install that never touched this setting.

## [1.19.2] - 2026-07-29

Repairs inbound message delivery for every configured chat, notification and
telephony surface. Anyone on 1.19.1 with a surface configured through the
settings UI should update: their surfaces are refusing inbound traffic.

### Fixed

- **A correctly-configured surface answered 401 to every inbound POST.** 1.19.1
  added a sweep that moves credentials still sitting in the clear in a config
  file into the encrypted secret store, leaving a `goodvibes://secrets/…`
  reference in the config. Delivery paths resolve that reference; the inbound
  webhook adapters did not. Each compared its config value byte-for-byte
  against the secret the caller presented, so it was comparing the reference
  TEXT against the real secret, a mismatch on every request. Nothing reached a
  session: messages sent to the daemon were rejected, and the only symptom was
  an unexplained 401.

  Operators who never had a plaintext credential to sweep were affected too.
  The settings modal has written references for these keys since before this
  round, so a surface configured through the UI has always been in this shape;
  1.19.1 is simply when a fresh sweep put existing installs there as well.

  Telegram in webhook mode was the worst case, because the two halves of one
  surface disagreed: the daemon registers the webhook with the RESOLVED secret,
  so Telegram sent exactly the right value and the adapter rejected it against
  the unresolved reference. Polling mode never reads that config value and was
  unaffected.

  Fifteen credential reads across twelve adapters now resolve through one
  shared helper before comparing: webhook, telegram, ntfy, google-chat,
  whatsapp (verify token and signing secret), msteams, matrix, mattermost,
  bluebubbles, imessage, signal, and telephony (webhook secret, token and
  Twilio auth token). A credential set as a literal, an operator who was never
  swept, or one configuring by environment variable, keeps working unchanged.

- **A credential that cannot be resolved now refuses the request instead of
  waving it through.** Seven of these adapters skip the comparison entirely
  when no credential is configured, which is the correct reading of an
  unconfigured surface. Resolving the reference in place would have made a
  BROKEN credential indistinguishable from an ABSENT one, and those seven
  surfaces, telegram, google-chat, matrix, mattermost, bluebubbles, imessage
  and signal, would have accepted any caller, including one presenting no
  secret at all. The shared helper reports "resolved", "absent" and
  "unresolvable" as three different answers, and a surface whose credential is
  configured but unresolvable now answers 503 and logs which config key is at
  fault, naming the key and never the value. A setting containing only
  whitespace counts as configured-and-broken for the same reason, rather than
  being trimmed into looking unconfigured.

### Changed

- **BlueBubbles reads its password from the request header first, and falls
  back to the `?password=` query parameter.** The query parameter still works,
  because the BlueBubbles server can only be configured to send it that way and
  removing it would break every existing install. But a credential in a URL is
  copied into access logs, proxy logs and referrer headers by things that were
  never asked, so a caller that can send the header no longer has its query
  parameter read instead. The comparison is also constant-time now, matching
  every other adapter.

## [1.19.1] - 2026-07-29

Write-ordering fixes for state held in `PersistentStore`. The entries below are
one defect shape appearing in different stores: a whole-file write built from a
snapshot taken when the write was requested, with nothing ordering the writes,
so two in flight at once finish in whichever order their renames land and an
older snapshot can come down on top of a newer one. The file then disagrees
with memory, and after a restart the state has silently gone backwards.

### Fixed

- **An approval that had been answered could go back to `pending` on disk.**
  `ApprovalBroker` wrote its whole store on every change, and the window is the
  one every create passes through: `requestApproval` puts the record in memory
  before it writes it, so a surface can resolve an approval while the write that
  created it is still in flight. When that happened, the
  create's rename landed second and restored the snapshot it took before the
  approval was answered. After a restart the record read back as `pending`, and
  because silence on a payment approval means denied, an approved purchase was
  eventually a denied one, the decision lost, in the path whose whole job is to
  keep it.

  Writes now go through a per-broker queue (`StoreWriteQueue`): one at a time,
  in call order, so the newest write is the one that survives. The snapshot is
  still taken when the write is requested; ordering is what was missing, and
  deferring the snapshot would let a write serialise records belonging to
  callers that had not committed yet. A failed write rejects for its own caller
  only and never becomes the queue, so one unwritable moment cannot wedge every
  write after it. `requestApproval` also writes the corrected store when it
  rolls a failed create back out of memory, so a record a neighbouring write had
  already carried to disk does not outlive the create that disowned it.

  This fix adds no API. `StoreWriteQueue` is internal to the SDK, and is the
  remedy the other entries in this section reuse where the store is written by
  a single process; one written by more than one takes the advisory lock at
  `PersistentStore.lockPath` instead.

- **The same unordered-write defect, in twelve more stores.** `ApprovalBroker`
  was where CI happened to catch it; the shape it caught is the shape every
  store built on `PersistentStore` had. Each of these now writes through the
  same per-call queue, and each is pinned by a test that fails with the real
  symptom when its queue is removed:

  - `UserPermissionRuleStore`, a revoked "always allow" rule came back and
    silently auto-approved the next matching ask. Durable user rules are
    consulted before anything prompts, so the revocation had no effect at all
    after a restart.
  - `DaemonBatchManager`, a cancelled batch job read back as `queued` and the
    next tick submitted it to the paid provider.
  - `SharedSessionBroker`, the 60-second GC sweep persists without waiting, so
    it could land over a `cancelInput`; the input read back as `queued`, and
    boot reconciliation spawns an agent for queued work.
  - `ChannelPolicyManager`, the audit flush is scheduled on every inbound
    message and was ordered only against itself, so a "disable this surface"
    ruling or an owner-allowlist seed could be overwritten by it.
  - The four automation stores (`jobs`, `runs`, `routes`, `sources`), shared by
    `AutomationManager` and `AutomationService`, the manager is designed for
    four concurrent runs plus a 2-second reconcile timer, and a completed run
    that read back as `running` was re-executed after a restart.
  - `TaskScheduler`, `add`/`remove`/`setEnabled` each fire a save nobody waits
    for; a deleted cron task came back and spawned an agent on the next start.
  - `CiWatchService`, a poll's write is requested before its network round trip
    returns, so a deleted watch could be restored and keep notifying.
  - `PrincipalRegistry` and `ChannelProfileRegistry`, a deleted identity
    mapping or channel binding could be restored by a create/set that started
    before it.
  - The distributed-runtime store, writes are fired unawaited from ordinary
    list calls; a rejected pair request read back as `pending`, which is a peer
    the operator turned away still able to complete pairing.
  - `CheckinReceiptStore`, an append-only log where the earlier write's
    snapshot does not contain the later receipt, so a check-in that contacted
    the owner could leave nothing on disk saying it ran.
  - `KVState`, `dispose()` racing a debounce that had already fired; a cleared
    key came back when the session was resumed.
  - `InboundMailHousekeeper`'s disclosure log, the one case where ordering the
    write alone would not have been enough, because each write is the file's own
    previous contents plus one entry. Its READ is inside the serialised unit too,
    so two overlapping sweeps cannot drop one sweep's record of what it reaped.


- **A lost workspace registration.** `WorkspaceRegistrationStore.add` / `remove`
  / `decline` were read-modify-writes with no exclusion of any kind, and this is
  the one daemon store a second PROCESS writes, `goodvibes register` in a
  project directory writes the same user-scoped file the running daemon writes.
  Two registrations that interleaved lost one of the two roots outright: no
  coverage for that project, and nothing anywhere saying so. Each mutation now
  runs under both an in-process chain and the advisory lock at
  `PersistentStore.lockPath`, which is the shape `PushSubscriptionStore` already
  uses and which that class's header directs read-modify-write callers to.

## [1.19.0] - 2026-07-28

Three capabilities the platform did not have, spending money, knowing who its
owner is, and reading mail as it arrives, plus the two boundaries they made
non-optional: every verb's input and output now carries its real type, and
externally-authored text is marked as such wherever it enters.

The operator surface goes from **443 to 464 methods**. Events (32) and peer
endpoints (6) are unchanged.

### Added

- **Payments, `payments.*` (7 verbs), new subpath `./platform/payments`.**
  `payments.checkout.begin`, `payments.checkout.fillCard`,
  `payments.cards.create` / `.list` / `.delete`, `payments.purchases.list`,
  `payments.budget.status`. The SDK owns budget arithmetic, the decision order,
  both approval-window state machines, the shipping ladder, message rendering,
  the audit ledger and the taint gate, all pure and injectable under
  `platform/payments/*`. The daemon serves the verbs; surfaces are wiring and UI
  only, with no decision logic. Card material and settings live in the
  daemon-owned config and secret tiers. Design of record: `docs/payments.md`,
  including §12.1's list of rulings taken and their reasoning.

  The premise is stated in the design and worth repeating here: a card turns a
  successful prompt injection from "sends an email" into "buys something", so
  the untrusted-content work below is a precondition of this feature rather than
  a companion to it.

- **Owner profile, `profile.*` (9 verbs), new subpath
  `./platform/owner-profile`.** `profile.get`, `.set`, `.append`, `.read`,
  `.person`, `.provenance`, `.forget`, `.undo`, `.status`. One Markdown file at
  daemon scope, read once into memory at boot and read back out at the cost of a
  property access. `profile.read` carries its own scope so enumeration is gated
  separately from keyed reads, and the closed-tier prose sections are reachable
  only through `person(name)`, `section()` refuses them. Every write takes an
  authority argument; it is never defaulted. Design and the four owner rulings
  it is built from: `docs/owner-profile.md`.

- **Real-time inbound email, `email.*` (4 verbs).** `email.inbound.status`,
  `email.expectation.open` / `.list` / `.cancel`. The daemon could send mail and
  could read mail when asked; nothing ever asked on its own, so there was no
  delivery path to fix, there was no delivery path. `platform/email/inbound/*`
  adds an IMAP IDLE watcher with a poll-loop fallback and backoff, a Gmail
  history-delta source preferred when Google is adopted, per-source cursor,
  record and expectation stores, a probed body-access capability check, health
  reporting on the daemon's own health surface, and an owner-notice path.
  Design of record: `docs/decisions/2026-07-27-inbound-email-design.md`; read §5 first.

- **`mcp.servers.reveal`**, reads back a configured MCP server entry.

- **New public subpath `./platform/runtime/path-shadow`**, resolves which
  binary on `PATH` actually answers for a command name, and reports the losers.
  Written after a stale `~/.bun/bin/goodvibes-agent` link shadowed a current
  install and the symptom looked like a version that would not update.

- **Typed IO for every catalogued verb.** `OperatorMethodInputMap` and
  `OperatorMethodOutputMap` go from 368 entries to **464**, every verb in the
  catalogue, generated rather than hand-maintained, with the coverage ratchet
  dropped to zero. The OpenAPI contract now renders 365 paths across 464
  methods with **0 marked `untyped-client-io`**.

- **An untrusted-content boundary that covers the paths it claimed to.**
  `platform/calendar/untrusted-events.ts` marks invitation-authored summary,
  description, location and attendee text; `platform/tools/fetch/untrusted-ingest.ts`
  closes the `fetch` tool, which recorded nothing at all while the browser
  engine and both mail surfaces recorded their reads, a page loaded through
  `browser.*` could not steer a send and the same page loaded through `fetch`
  could. `platform/security/untrusted-surface-language.ts` gives the refusal
  wording one owner. Card-shaped content is refused on remote channels and
  redacted out of inbound mail.

- **A credential scope registry.** `platform/config/credential-scope-registry.ts`
  names every credential the platform stores and whether the daemon needs one,
  so daemon-needed credentials are written at daemon scope no matter which
  surface captured them.

### Changed

- **`OperatorMethodInput` and `OperatorMethodOutput` are now indexed accesses,
  not distributive conditionals, and the permissive fallback is gone.**
  Every id has a rendered entry, so the lookup no longer needs a conditional
  branch. It could not keep one: relating a client object literal to an
  interface generic over the 464-id union instantiated the conditional once per
  id and produced **TS2590, "Expression produces a union type that is too
  complex to represent"** in `packages/operator-client/src/client-core.ts` and
  `packages/sdk/src/browser-scoped.ts`. Rationale:
  `docs/decisions/2026-07-28-operator-method-io-is-an-indexed-access.md`.

  **This is the breaking part for consumers.** Ids with no map entry used to
  resolve to `{ [k: string]: unknown }`, which accepted anything. They now carry
  their real shapes and their real `required` arrays. Measured against the webui
  as the worst case: of the 33 distinct method ids it invokes, **22 now enforce
  at least one required field**, and a bridge type that still declares them
  optional is a compile error at the re-pin. That is the wanted outcome, the
  server was already refusing those calls and the consumer could not see it. The
  full table is in `docs/decisions/2026-07-28-webui-repin-required-fields.md`.

- **Every catalogued verb declares its handler requirement**, so a composition
  that cannot serve a family says so at registration rather than at call time.

### Fixed

- **A channel reported `healthy` because its token was in config, not because it
  worked.** `ChannelStatusSnapshot.state` was computed from credential presence
  alone, so a Telegram bot whose ingress had stopped kept reporting healthy for
  as long as its token stayed configured: a message was sent, no reply came, and
  every surface agreed everything was fine. Four surfaces were worse, Slack,
  Discord, ntfy and the generic webhook reported healthy whenever their delivery
  switch was on, without checking for a credential at all. Meanwhile
  `BuiltinChannelRuntime.telegramIngressStatus()`, the function that knew the
  answer, including the named reason ingress was inactive, had no caller.

  The reported state now answers whether the channel can send and receive right
  now. `ChannelHealthState` distinguishes `healthy`, `degraded`, `dead`,
  `unknown`, `unconfigured` and `disabled`, and every snapshot carries the
  `ChannelRuntimeObservation` its state was derived from, reason included. One
  rule resolves it (`resolveChannelHealthState`), so a surface cannot report
  health without an observation behind it.

  Telegram is read from the ingress supervisor (webhook mode counts as armed, it runs no poll loop by design, and reading `running` alone would have called
  a correctly registered webhook dead). Slack, Discord and ntfy are read from
  the provider connection manager. Every other built-in surface receives through
  a webhook this daemon merely registers and therefore cannot tell a working
  provider from a silent one, those report `unknown` and say in plain words
  that configuration is all they know. No invented greens.

- **A credential that is declared but resolves to nothing is now its own
  state.** Measured on this project's own machine: `daemon/secrets.enc` was
  `{}`, the Telegram token sat in `agent/secrets.enc` and `tui/secrets.enc`, and
  `daemon/settings.json` pointed at
  `goodvibes://secrets/goodvibes/TELEGRAM_BOT_TOKEN`. Every daemon send failed
  with "Missing Telegram bot token" while the agent's own path sent fine through
  its own store, and both reported the same health, because a reference is a
  non-empty string and that was all "configured" ever meant.

  `describeBuiltinSecret` now resolves what it describes, so
  `ChannelSecretStatus` carries `resolved` alongside `configured` and a `source`
  of `unresolved`, and the snapshot carries `credentialResolves`. The health
  state `unresolved` sits between `unconfigured` (nobody believes it works) and
  `dead` (it resolved and the runtime is down), and the reported reason names
  the field rather than the symptom. The doctor gains a matching
  `credentials-resolve` check. It costs a store read, no network, no trial
  send. An observed working path still outranks it, so a surface reading its
  credential through a path this describer does not model is never called broken
  while it is demonstrably carrying traffic.

- **A dead channel now reaches the owner instead of sitting in a field.**
  `ChannelHealthWatcher` sweeps the registry, and the daemon announces a channel
  that stops working over a channel that still does, never over the failed one.
  Recoveries are announced to whoever was told about the failure, a channel that
  stays dead is repeated on a long interval rather than mentioned once, and
  `unknown` is not treated as failure so webhook-delivered surfaces do not cry
  wolf. When nothing survives to carry the notice, that fact is logged at ERROR
  with the alert, so the log says both that a channel died and that nobody was
  told.

- **Credentials already stranded in a surface silo are lifted to the daemon
  tier on start.** Routing new writes correctly fixes nothing for someone who
  already ran setup, the owner ran `/google adopt` in the agent, it reported
  success, and the credential landed where that build put it. The daemon
  previously enumerated only its own surface root, so a credential left in
  `~/.goodvibes/agent/` was invisible to the one thing that could lift it.
  `listDetailedForMigration` now reaches every surface, project and user store
  on the machine, and `migrateOnSurfaceStart` gives a surface the same entry
  point so a machine whose daemon has not run yet is still repaired. A
  plaintext-credential sweep moves values out of settings files, and the
  migration no longer destroys the credential it has just saved.

- **The publish rehearsal was stricter than the publish.**
  `scripts/publish-packages.ts` applied a check on the `--dry-run` path that the
  real publish path did not, so a rehearsal could fail on something a genuine
  publish would have accepted. Both paths now run the same checks.

- **Test temporary directories leaked.** Several suites created throwaway home
  and store directories per case without reaping them; on a tmpfs that
  exhausted inodes. The suites reap, and a regression gate counts containment
  rather than reading the hook.

### Migration

- **Re-pin consumers to 1.19.0 and expect required-field compile errors.** Any
  bridge or wrapper type that declared an operator method's input fields
  optional because the id previously fell through to the permissive fallback
  must now declare the real required fields. See
  `docs/decisions/2026-07-28-webui-repin-required-fields.md` for the measured
  per-id table.

- **`./platform/payments` and `./platform/owner-profile` are published for the
  first time.** Consumers carrying a local overlay or `file:` tarball for either
  can restore their npm pin. The duplicated `WEBUI_CARD_ENTRY_CONDITIONS` copy
  in the webui can be deleted and imported from the SDK, see
  `docs/decisions/2026-07-28-payments-release-gates.md`.

- **Daemon-needed credentials move to daemon scope on first start of 1.19.0.**
  The migration copies rather than moves, and is idempotent. No action required;
  a capability that reported itself unconfigured next to a working credential
  should stop doing so.


## [1.18.1] - 2026-07-27

### Fixed

- **A mail route on a daemon without mail deps dispatched into itself 256 times
  and then blamed load.** 1.18.0 made `email.*` served and invokable, and its
  REST paths reachable, but only on a composition that hands the mail verbs
  their dependencies. On one that does not (a bare `bootDaemon`, an embed, a
  test harness), the handler is absent, and that turned out to be a cycle rather
  than an answer.

  `invokeGatewayMethodCall` has two arms: run the attached handler in process,
  or, no handler, but the descriptor advertises an `http` binding, synthesize
  a request to that path and feed it back into the real router. The second arm
  exists for verbs whose implementation is a genuine HTTP route elsewhere in the
  chain. It stopped being safe when the gateway REST table gained rows for the
  handler-backed families, because those rows map the advertised path straight
  back to the SAME methodId. The synthesized request re-entered the same arm and
  synthesized again. Before those rows existed the synthesized request 404'd and
  the loop ended in one hop, the "plain 404" the route-reconcile module
  documents. Adding them closed the cycle.

  Measured on a 1.18.0 daemon: one `GET /api/email/inbox` produced **256 nested
  dispatches**, then answered
  `503 ws-call-overloaded, Daemon is at its concurrent WS-call cap (256)`.

  Both halves of that were wrong. The capability was not wired, which is a fixed
  and terminal condition, not a transient capacity problem that might clear on
  retry, anyone reading that message would have gone looking at load, and load
  was never involved. And a single request consumed the daemon's entire
  concurrent WS-call budget, so a handful of them would have starved every other
  caller on the daemon.

  Two guards, deliberately independent:

  - An advertised binding that routes back to its own methodId is no longer
    dispatched at all. There is no other implementation to reach, so "no
    handler" is terminal, and the caller is told exactly that: **501** with
    `code: NOT_INVOKABLE` and a message naming the capability and saying it is
    not wired up in this composition, a supported configuration, described as
    one rather than as a fault.
  - A synthesized request now carries its dispatch depth, and one that re-enters
    the dispatcher is refused as a **loop** (500, `INTERNAL_ERROR`) rather than
    reported as capacity. Depth travels with the request rather than being
    tracked per path, because two clients legitimately asking for the same path
    at the same moment are not a cycle and a path-keyed set would call them one.

  Verified against a real daemon the same way the defect was found, counting
  dispatches: `/api/email/inbox`, `/api/email/inbox/{uid}` and
  `/api/email/drafts` go from **256 dispatches and a 503** to **0 dispatches and
  a 501**, while `calendar.events.list`, whose handlers do attach from
  `homeDirectory` alone, still returns its real `CALENDAR_NOT_CONFIGURED`, and
  `/status` is untouched.

- **The gate that should have caught it.** `test/gateway-self-dispatch-loop.test.ts`
  reads the self-routed method ids out of the real REST table rather than a
  hand-kept list, so a family added later is covered without anyone remembering
  to add it. For each one it asserts the two invariants that matter, never a
  `ws-call-overloaded` answer, and never a re-entry into the router, plus the
  honest 501 for the verbs that reach the dispatch arm unobstructed. Checked by
  reverting the guard: 41 of its 68 assertions fail without the fix and all 68
  pass with it, so it is a gate rather than decoration.

### Changed

- `readBodyBounded` moved from `platform/daemon/control-plane.ts` to its sibling
  `platform/daemon/helpers.ts`. No behaviour change; the guards above pushed
  control-plane.ts over the 800-line cap, and an unrelated helper was the honest
  thing to move rather than trimming comments off the file until it fit.

## [1.18.0] - 2026-07-27

Mail, calendar and a browser stop being things a surface implements and become
things the platform serves. Everything below follows from that one move: the
Google connector, the IMAP/SMTP email service and the Playwright browser engine
were implemented inside products, so a daemon, the one runtime with no surface
attached, could not read a mailbox, answer a calendar request or open a page.
Scheduled work, triggers and inbound channel messages had no way to do any of
it. All three are now SDK code, served over the operator contract, with the
products consuming them instead of carrying their own copy.

Serving them from an unattended process is what makes the security half of this
release necessary rather than optional, and it is the larger part of the work.

### Added

- **`./platform/google`**, the Gmail and Google Calendar connector, hoisted out
  of the agent. `./platform/google/node` holds every node built-in it needs, so
  the connector proper stays runtime-neutral: sockets, files, processes and
  listeners are injected.

- **`./platform/email`**, the IMAP4rev1 client, the SMTP submission client, the
  service that resolves config and secrets and drives them, the writing-style
  draft composer and the Personal Ops lane descriptors. `./platform/email/node`
  carries the node-only half for the same reason.

  New capability inside the client, not just relocation: `fetchMessage(uid)`
  reads a whole message over UID FETCH (a sequence number from an earlier
  listing may now be a different message), reads headers and BODYSTRUCTURE and
  then only the `text/plain` and `text/html` sections, attachments are reported
  from the structure and their bytes are never downloaded, so a 30 MB archive
  costs a filename and a size. Every fetch is `BODY.PEEK`, asserted on the wire
  bytes a fake server receives, because a plain `BODY[` marks the owner's mail
  read behind their back. `appendDraft` uploads as a literal counted in BYTES,
  discovers the Drafts folder by `\Drafts` special-use (RFC 6154) then by name
  then by fallback, Gmail's is `[Gmail]/Drafts` and a hardcoded name creates a
  stray folder there, and refuses CR/LF in every caller-supplied header field
  rather than sanitizing it. `APPENDUID` is reported when the server advertises
  UIDPLUS and `null` when it does not; no id is invented.

- **`./platform/browser`**, the Playwright browser engine, hoisted out of the
  agent, with the session-ownership vocabulary it enforces: `launch` starts a
  browser this daemon owns and may close, `attach` connects to one it did not
  start and may never close, `release` lets go of an attached browser while
  leaving it running.

- **`./platform/security`**, the untrusted-content contract: the standing rule
  text, the per-process ingest ledger, the outward-effect decision and the port
  factory a browser engine is handed. This was the agent's module, which was
  correct while the agent was the only runtime that could both read a page and
  send a message. It is not any more.

- **Nine mail and calendar methods are served and invokable.**
  `email.inbox.list`, `email.inbox.read`, `email.draft.create`, `email.send`
  and the `calendar.*` family reconcile live: handlers behind an
  `EmailGatewayService`/`CalendarGatewayService`, rows in the gateway REST
  table, flags cleared. The advertised paths are unchanged, the catalog was
  always honest about where these live; what was missing was an implementation
  the daemon could reach.

- **CalDAV as a second calendar backend** alongside Google: discovery, event
  list/get/create, `.ics` import and export, reading `surfaces.calendar.*`
  through injected config and secret ports and speaking to an injected HTTP
  port. Which backend answers is decided in the composition, a configured
  CalDAV server, else a connected Google account.

- **24 `browser.*` verbs, with routes and handlers**, so a caller with no
  surface process attached can drive a browser: navigate, snapshot, click,
  type, select, press, scroll, wait, read text, extract, screenshot, tabs,
  history and the full session lifecycle. That is the whole surface a product's
  browser tool exposes rather than a convenient subset, and a test maps each of
  the tool's actions to the verb that serves it so a later change cannot quietly
  leave the daemon a smaller browser than a surface has. The route layer imports
  nothing from `platform/browser`, so the engine's guarantees are preserved by
  not re-deciding them: a session the daemon did not launch is still refused a
  close by the session registry rather than by a second opinion in the routes.

- **A daemon-owned secret tier, and 25 new `surfaces.email.*` /
  `surfaces.calendar.*` schema keys.** The paths were already daemon-owned,
  which fixed WHERE a value is stored; it did not make them settable, because
  the settings modal renders from `CONFIG_SCHEMA` and none of these were in it.
  So the handlers' own errors, "Set `surfaces.calendar.caldavUrl` and
  `surfaces.calendar.caldavUser`", named keys no operator could reach through
  the UI that told them to set them. Both spellings of the IMAP settings are
  declared, because both are read: the inbox provider reads the flat
  `imapHost`/`imapPort`/`imapUser`/`imapPassword` and the triage tagger reads
  the nested `imap.*`.

- **`describeSenderClaimNeutrally`**, a shared sender-claim describer for a
  product with no wording of its own. The SENTENCE a person reads belongs to the
  product, so `EmailServiceDeps.describeSenderClaim` stays a required port; the
  DECISION it reports does not. A `From:` header is a claim, sender
  authentication raises display confidence and nothing else, and
  `commandAuthority` is the literal `'none'`, the type makes any other
  authority value a compile error.

### Changed: the email trust model

- **A derived outward send is refused, not disclosed.** A send from the daemon
  used to be allowed with a disclosure attached, on the reasoning that an
  unattended process has nobody to take a refusal to. That is backwards: a
  disclosure is a note in a receipt nobody reads, on the one surface with no
  human watching, and an unattended daemon is exactly where an injection pays
  off.

  What makes the strictness affordable is asking a narrower question, not "has
  this process read anything untrusted", which is permanently true in a daemon
  and therefore decides nothing, but "does THIS action's content derive from
  what was read". A scheduled report built from a database proceeds. A send
  whose recipient, subject or body repeats text from a page or a mailbox is
  refused, and the refusal shows the overlapping text so it is checkable rather
  than asserted. Disclosure is kept for the sends that pass; it stops being the
  only protection.

  **The check is connected to the paths that read.** A peer round verified this
  at runtime rather than by reading and found it inert: no production path
  supplied the text it compares against, so `taintSourcesThisTurn()` returned
  empty and the refusal refused nothing. A security check that silently passes
  everything looks exactly like a working one. `UntrustedContentPort.recordIngest`
  and `EmailServiceDeps.recordUntrustedIngest` now carry content,
  `createUntrustedContentPort` forwards it, `BrowserEngine` records page text
  from `readText`/`snapshot`/`extract`, and `EmailService` records subject and
  body, proven end to end: two ingests, two taint sources, a send repeating the
  injection refused.

  **Recipient redirection is caught by exact containment**, not by length:
  `accounts-payable@vendor.example` is 3 words and 31 characters, under both
  thresholds, so an injection that only changes where mail goes slipped past a
  length test while the comment claimed it was covered. One exemption: replying
  to the ENVELOPE SENDER, established from delivery evidence rather than a
  `From:` header.

  **A turn now begins on `explicitUserRequest`.** `startTurn()` had no
  production caller, so "this turn" meant "since process start", harmless
  driving a disclosure, wrong driving a refusal, since a daemon up for a week
  carried a week of strangers' text as evidence against every send. Automated
  work deliberately does not reset it, so content cannot arrange for the record
  of itself to be erased.

  Two false-positive classes are fixed without touching `MIN_SHARED_CHARS`
  (which would weaken the verbatim-token case the check exists for): a span
  appearing in two or more distinct origins is boilerplate rather than
  derivation, and quoted regions are stripped from a reply body before checking.
  An injection placed outside the quote is still caught.

- **Links are validated before navigation.** Every rule exists because a naive
  check fails to a specific attack, and each refusal names which: userinfo
  (`https://accounts.google.com@evil.example` reads as Google), scheme,
  homograph (mixed-script labels refused outright rather than similarity-scored),
  eTLD+1 comparison (`google.com.evil.example`, `google-verify.example` and
  `accounts-google.example` all defeat `endsWith` or `includes`), redirect
  chains where every hop is re-validated and any hop leaving the domain refuses
  the chain, shorteners refused by name, IP literals, and non-443 ports. Refusal
  is loud and carries both domains, because a refused verification link is often
  something the owner has to finish by hand.

  **The public-suffix snapshot is generated, not curated.** Its drift check
  found on first run that the hand-written list held 174 of 5,484 ICANN
  multi-label suffixes, leaving 5,332 under which two different registrants
  compared equal. It is 5,501 entries now and the check is green. It is bundled
  and never fetched at runtime; a weekly workflow outside `ci.yml` fails on
  drift, and its text says what a red run means, a narrowing of coverage, not
  an outage, because the single-label fallback keeps unknown suffixes resolving
  correctly.

- **Verification expectations are scoped to what the agent is doing now.** An
  expectation is opened only for a signup it is completing or a login it is
  performing, so unsolicited verification-shaped mail with no open expectation
  can never cause an action. The login case correlates far more weakly than the
  signup case, the address is one the owner already gave out, so it is
  compensated: the link must be on the EXACT domain rather than a tolerated
  subdomain. Ambiguity stops everything: two messages matching one expectation
  act on neither and surface both, because a phisher racing a genuine login is
  precisely what produces two, and choosing is a coin flip.

- **Trust tiers are declared per surface**, with no middle tier, a middle tier
  is where "this one is probably fine" lives, and the attack is content that
  looks fine. Sender authentication informs the sentence a human reads and never
  the tier: a phisher who owns their domain and configures DNS correctly passes
  DKIM, SPF and DMARC.

- **A send to the owner in person is exempt from the taint refusal** (owner
  ruling: the owner is the trust root, not a third party, and telling them what
  arrived is the point of an assistant reading their mail, "what came in overnight"
  necessarily reuses the words of what came in). The exemption is drawn as
  narrowly as it can be, and every narrowing is tested as an attack that must
  fail: the owner's configured addresses only, never a domain (that would exempt every
  colleague, and a forward to a colleague is third-party disclosure), never a
  pattern (no plus-address folding), and never partial, a send to the owner AND
  anyone else is refused, because naming the owner first and slipping a second
  recipient in beside them is exactly how this would be used. Identity comes from
  configuration alone (`email.fromAddress`, `email.username`,
  `surfaces.email.from`/`.user`/`.username`) and never from a `From:` header,
  `Reply-To:`, delivery evidence, the ledger or the body. Nothing configured
  means no identity, so the exemption cannot fire and the refusal stands. It
  exempts the taint rule and nothing else: link validation, the confirmation
  gate and the explicit-user-request rule all still apply.

### Changed

- `browser.tabs.new` is now **`browser.tabs.create`**, on `POST /api/browser/tabs`
  beside the GET that lists them, opening a tab IS creating one, so it took the
  core verb rather than an exemption. The other seventeen flagged browser verb
  tails get a documented exempt category instead: these are the operations a page
  and a browser process actually have, and renaming them to CRUD words would
  describe something else. Navigate is not update; press is not set.

### Fixed

- **A Telegram 409 is never terminal, and its cause is established rather than
  guessed.** Inbound Telegram went permanently dead on a live machine: polling
  stopped at 12:24 and stayed stopped until a human restarted the daemon, with
  every message in between unread. Telegram uses 409 for two unrelated
  situations, a registered webhook, and another process long-polling the same
  token, and they were told apart by matching the description against
  "terminated by other getUpdates", with `isWebhookConflict` defined as "409 and
  not concurrent". Webhook was therefore the DEFAULT for every 409 whose
  description was missing, reworded, or replaced by an intermediary's error
  body. A string that has to be exhaustive to be safe is a guess, not a
  classification.

  `getWebhookInfo` is now the authority and the description only enriches what a
  person reads; the decision moved to `conflict-policy.ts` as pure data, so every
  branch is provable without a socket. Neither cause is fatal: a proven stuck
  webhook escalates to an error naming the fix and keeps retrying, and a
  competing consumer is reported so a cluster coordinator can stand the node
  down, then retried anyway, with `cluster.enabled` off there is no election to
  stand down to, which is exactly how the failure became permanent. Retries are
  jittered so two consumers cannot settle into lockstep terminating each other's
  long poll, and a surface that is up but not consuming reports itself blocked
  with the reason instead of sitting silent.

- **A throwaway daemon could replace the machine's daemon.** A daemon started
  from a scratchpad with `--daemon-home` found the machine's service unit not
  running, wrote its own scratchpad `ExecStart` into the systemd unit and
  exited; systemd then supervised the throwaway, which read the real home's
  config and the real home's credentials and long-polled the real bot, the
  collision that produced the 409 above. A daemon whose home was overridden now
  never adopts the machine service unit, and the check runs BEFORE
  `service.enabled` deliberately: that key is client-owned and resolves against
  the real home, so a test tree's own opt-out was written and never read.
  Isolation that depends on the isolated process reading its own settings file
  is not isolation.

- **`SecretsManagerOptions.daemonHome` is finally passed.** Its own doc always
  said a caller honouring `--daemon-home` should resolve and pass it; no
  composition root ever did, so the override moved the identity directory and
  nothing else while the credential store stayed in the real home.
  `describeSecretIsolation` reports which tier still reaches it, because the
  interesting answer is not "isolated: false" but which of the three roots
  leaked.

- **Surfaces filed daemon credentials where the daemon could not read them.**
  The daemon-owned secret set is derived by walking enumerated daemon-owned
  config paths, not by prefix; `surfaces.` has always been a daemon-owned
  prefix, but nothing enumerated `surfaces.email.password` or
  `surfaces.calendar.caldavPassword`, so the password went to whichever client
  store the operator happened to be sitting in. The whole mail and CalDAV
  connection is now declared, not only the passwords, a password with no host
  and no user is not a usable credential either. An explicit scope also beat
  daemon ownership, and `/secrets set` passes one on every call, so the ordinary
  path a person takes to store a credential defeated the routing outright.
  Daemon ownership now wins, the write is relocated rather than refused, and the
  relocation is disclosed: `set()` logs it naming both scopes, and
  `resolveSecretWriteScope` is exported so a surface can say where a credential
  is going before it asks. `delete()` gets the same treatment, or a revoke
  narrowed to the wrong scope would report success and leave the live copy in
  place.

- **A daemon-owned app-layer key bricked `ConfigManager` construction.**
  `email.*`, `calendar.*` and `google.*` are app-layer sections a product
  materializes at runtime, and the daemon-tier overlay runs inside the
  `ConfigManager` CONSTRUCTOR, before any product has called its `ensure*`
  seeding. So a daemon settings file containing `email.imapHost`, a path the
  platform itself declares daemon-owned, made `resolvePath` throw "section
  'email' does not exist" and every `ConfigManager` built against that directory
  failed to construct: storing a value correctly made it impossible to read
  back. The overlay now creates the missing section, which cannot become a hole
  for arbitrary keys because it only ever yields paths on the declared
  daemon-owned list.

- **Config reads go through one guard.** `resolvePath` throws on an absent
  section and every connector path is app-layer, so on a machine where nobody
  ran setup the first read threw `Invalid config path` instead of reporting that
  nothing was connected.

- Mail addresses reach log fields as a digest and never as themselves.

- Two IMAP defects found while building on the module: literals were consumed by
  CHARACTER count while the socket decodes UTF-8, so any message with an
  accented character desynchronized the reader until it timed out (now counted
  in bytes); and mailbox names went through the credential quoter, which rejects
  8-bit characters, making every non-English folder name unusable (now encoded
  as RFC 3501 modified UTF-7).

- `email.draft.create`'s output no longer requires `uid`, it is the `APPENDUID`,
  which only a server advertising UIDPLUS returns, and inventing one for every
  other server produces a number a later fetch cannot resolve. It reports the
  Drafts mailbox it actually landed in instead.

- Errors from the mail composition translate into honest statuses rather than
  collapsing into a 500: not-enabled and not-configured are the operator's own
  unfinished setup and answer 400, a refused password answers 401.

- Layer 2 of the Google browser-flow test no longer launches a real Chromium
  behind an availability gate, it ran nothing on machines without a provisioned
  browser. It drives the adapter against a fake engine now and runs everywhere.

## [1.17.2] - 2026-07-27

### Fixed

- **1.17.1 asked consumers for something it did not hand out.**
  `RuntimePollerOwners.cancelHostedAgentRuns` shipped as a REQUIRED member, and
  the shared implementation it names, `cancelAllAgentRuns`, was reachable from
  no published subpath at all. Every fork that composes its own runtime graph
  (goodvibes-tui, goodvibes-agent) therefore had a contract it could satisfy
  only by re-writing the cancel loop by hand. It is now exported from
  `./platform/tools`, alongside the `AgentManager` those forks already import
  from there.

  Worth stating because it bears on the gate added in 1.17.1: the subpath
  surface check did NOT catch this, and could not. It records what a subpath
  exports, so it sees a required member being added and it sees an export being
  removed, but "a required member that nothing published can satisfy" is a
  different shape, and it took a consumer failing to compile to find it. There
  is now a test that builds the owners object the way a fork builds it, from the
  published barrel, so the contract cannot again demand what the package does
  not offer.

## [1.17.1] - 2026-07-27

### Fixed

- **A daemon that never bound a socket still left work running.**
  `DaemonServer.stop()` released only what `start()` had wired, so a daemon
  constructed and stopped without ever accepting a connection, a failed bind, a
  short-lived embed, a test, kept 78 constructor-owned pollers ticking.
  Construction-owned work is now released whether or not a socket was bound.

- **`PushService` had no `dispose()`.** Its escalation scheduler outlived the
  service.

- **The `ProjectIndex` built by `registerAllTools` was never released.** The
  orchestrator builds one per non-default agent working directory, each holding
  a debounced flush timer reachable only from the tool closures of a cached
  registry.

- **A close during initialization raced in the inbox cursor store.**

- **`RuntimePollerOwners` is all-required for a reason.** `homeGraphService` had
  a `dispose()` from the day it was written and simply was not named in the
  list, so its post-sync self-improvement pump, a rescheduling loop with as
  many as ten rounds, kept running after disposal.

### Changed

- **Graph disposal now cancels the agent runs the graph was hosting**, and
  reports how many. This is a deliberate behaviour change, not a leak fix: by
  `dispose()` time the fleet registry, orchestration engine, process registry
  and event bus are already gone, so an agent still described as "running" is
  orphaned rather than preserved, its provider call stays in flight and it
  sleeps out its retry backoff with nothing left to report to.

- **`RetryConfig` gained an optional `signal`**, threaded through ten provider
  call sites. Additive and optional, no consumer has to change, but it does
  touch a public type in a patch release, which is worth saying plainly.

  Equally worth saying: mutation testing showed this threading is NOT
  load-bearing for the test that motivated it. An aborted request fails
  non-retryably before it ever reaches the backoff, so the test passes with the
  signal removed. It is kept on its own merit, a caller that cancels should not
  wait out a sleep it no longer needs, and not as a fix for that failure.

### Internal

- **The published subpath surface is now gated.** `api:check` runs api-extractor
  over `index.d.ts` and `embed.d.ts` only, so everything reachable exclusively
  through a subpath export was invisible to it: `RuntimePollerOwners`,
  `PushService`, `RetryConfig`, `HttpListener`, `AgentOrchestrator` and
  `cancelAllAgentRuns` appear in NEITHER rollup. Consumer forks implement some
  of those contracts, so adding a required member to one is a breaking change
  that no gate in this repository caught, which is exactly what happened when
  `cancelHostedAgentRuns` went in, surfacing only because somebody checked by
  hand.

  `api:check` now also records every exported name across all 135 typed subpath
  exports, plus the required member names of every exported interface, and fails
  on drift with the consumer impact spelled out. What it does NOT capture, so
  nobody reads more into it than is there: parameter and return types, generics,
  member types, and optional members. A required member whose TYPE changes
  incompatibly still passes. The two rollups remain the authority for the root
  and embed entry points.

## [1.17.0] - 2026-07-27

### Added

- **LAN leader election, so one network runs one reader of your inbox.** When
  the same install runs on more than one machine, every copy independently
  polled the shared inbox and one message was answered twice. Nodes now elect
  exactly one consumer, PER SURFACE: a laptop can hold the work Slack account
  while a desktop holds the mailbox, and losing a machine moves only the
  surfaces it was reading. Off by default (`cluster.enabled`), sharing inbound
  work is something you switch on.

  A surface's identity never reaches the network in the clear. It travels as a
  domain-separated digest, so what a neighbour can capture names no topic, chat
  or account. Slack and Discord are contested under the workspace the provider
  reports rather than a placeholder, because a placeholder would put two
  different workspaces into one election and starve whichever lost.

- **Group membership with real keys** (`platform/cluster`). Which machines are
  "us" is a roster you state, not whoever happens to be on the subnet. Every
  datagram is signed under a group key, rotation runs with a dual-generation
  acceptance window so a rotation does not look like a dead leader, and a
  removed machine stops being heard on the same tick. Group key material is
  daemon-owned and deliberately NOT replicated: a node without it is a node
  outside the group, and replicating it over the group bus would let anyone who
  can hear traffic gain membership.

- **A daemon secret tier** (`<daemonHome>/secrets.enc`). Daemon ownership of a
  credential is derived from daemon ownership of the config path that names it,
  so a secret cannot drift out of step with the setting it serves, and mail
  credentials follow a handover to whichever node takes over.

- **A runtime disposal seam** (`platform/runtime/disposal`). `RuntimeServices`
  now disposes, and `DaemonServer.stop()` calls it, so a daemon told to stop
  stops what it started instead of leaving timers and pollers running.

- **Config replication across the group**, fail-closed: a key replicates only
  if it is daemon-owned AND a replicated path names it, and a daemon-owned
  domain nobody has ruled on stays local.

### Changed

- **Updates catch up after downtime, and a bad one rolls itself back.** A
  daemon that was off while releases shipped now settles and checks on boot
  rather than waiting out a full interval, and repeated failed starts restore
  the kept previous version and hand over to it.

- **`agent_harness` catalogs disclose a shortened page.** A populated page used
  to carry no note, on the reasoning that it speaks for itself. "Showing 20 of
  300" read as a complete answer is the same failure as an empty page read as
  "no such capability", only slower.

### Fixed

- **A path the daemon owns is now stored somewhere.** `isDaemonOwnedConfigKey`
  consulted the schema keys and the daemon-owned prefixes but not
  `DAEMON_OWNED_NON_SCHEMA_CONFIG_PATHS`. That list previously held only paths
  that also matched a daemon prefix, so the gap was invisible, until this
  round added five credential paths with no such prefix. A key nobody claims is
  not stored twice, it is stored NOWHERE: setting `email.passwordRef` was
  accepted, returned a `goodvibes://` reference, wrote the secret, and
  persisted the reference to neither tier. The password was gone on next start.

- **A stale-lock takeover could hand out two holders.**
  `acquireCrossProcessLock` judged a lock stale, then built a staging file,
  wrote a payload, and renamed it over the lock path, without re-checking that
  the lock was still the file it had judged. The takeover ticket serializes
  takeovers against each other but not against the plain-create path, so a
  stale holder could release, another waiter's `open(…,'wx')` could land a
  fresh live lock, and the rename replaced it. The winner now re-checks the
  lock's inode identity immediately before the rename.

- **A machine refused re-entry to its group was told nobody answered.** A
  refused `REJOIN` got no reply at all, so the machine waited out its full
  admission timeout and reported that the group was unreachable, when the
  group had heard it and decided against it. There is now an explicit
  `REJOIN_REFUSE`, signed with the refuser's identity key, which a returning
  machine can verify against the roster it stored before it left. Only an
  AUTHENTICATED refusal is final; unverifiable replies are reported as such and
  never treated as proof, so nothing on the network can evict a machine by
  shouting at it.

- **The activity log keeps what it said it wrote.** A line logged immediately
  before an exit could be lost with the process. Every handover, rollback and
  orderly exit now flushes first, so an update that goes wrong no longer reads
  as a daemon that vanished mid-sentence.

- **`McpPermissionManager.registerServer` skipped the security refresh** when a
  server was re-registered, and the URL-encoding detector read ordinary format
  strings as obfuscation.

- **A surface rescued from a dead machine is not handed straight back to it**,
  and a surface that keeps being refused is retried less and less often.

### Internal

- The build no longer deletes the output tree before rebuilding it. For the
  length of a rebuild the compiled SDK did not exist, and a dev-linked consumer
  could resolve none of its imports, the mechanism behind a run of test
  failures that only appeared under concurrent load. Orphans are now swept
  after the build from tsc's own emitted-file list. The workspace lock also
  moved to the shared git directory, so worktrees of one checkout serialize
  instead of racing.

## [1.16.1] - 2026-07-26

### Fixed

- **A consumer could not pass `conversationGateConfig` to `SharedSessionBroker`
  at all.** `ConversationGateConfigReader.getCategory` was typed with the
  literal `'conversationGate'`, and `ConfigManager.getCategory` is generic over
  `keyof GoodVibesConfig`, a union `conversationGate` only joins through the
  module augmentation in `config/schema-domain-conversation-gate.ts`. Inside
  this package that augmentation is always loaded, so the SDK's own composition
  root compiled and the defect was invisible. A consumer's program loads only
  the declarations its own imports reach, so there a plain `ConfigManager` was
  rejected by the very interface written to accept it:

      Type '"conversationGate"' is not assignable to type 'keyof GoodVibesConfig'

  Which meant the one line that makes the daemon honor `conversationGate.mode`
  and `gatedSurfaces` on the live-agent handover path could not be written in
  `goodvibes-tui` or `goodvibes-agent`, the gate silently ran on defaults in
  both. The parameter is now `string`, so the contract depends on no
  augmentation, and `test/types/conversation-gate-config-reader.ts` pins the
  assignment from a consumer's vantage point by resolving through the package
  name rather than a relative path (which is the only vantage point from which
  the failure was visible).

## [1.16.0] - 2026-07-26

### Added

- **A work proposal is deliverable on every surface the conversation gate
  covers.** The gate answers an inbound channel message conversationally and,
  when the message reads as a work request, proposes the work over the channel
  it arrived on. Delivering that proposal went through a direct per-surface
  push implemented for Slack, Discord and ntfy only, so on Telegram, Google
  Chat, Signal, WhatsApp, telephony, iMessage, Microsoft Teams, BlueBubbles,
  Mattermost, Matrix and Home Assistant the proposal existed and could never
  be shown. The owner was asked nothing, saw nothing, and the work sat waiting
  for an answer to a question that was never posed.

  The notice now travels the same path a conversational reply already
  travels, the surface's channel plugin, its `renderEvent`, and the channel
  delivery router, so any surface the platform can talk to can carry a
  proposal. There is no second, gate-only delivery path to keep in sync. A
  channel that reports non-delivery and a transport that throws are both
  refusals, named in the log and in the returned outcome; neither is reported
  as a delivery. The direct per-surface push remains as the fallback for a
  surface with no registered plugin, and still throws by name for a surface it
  does not implement.

- `listDaemonOwnedConfigPaths()` and `DAEMON_OWNED_NON_SCHEMA_CONFIG_PATHS`
  from `platform/config`: the set of daemon-owned config paths including those
  that have no scalar schema entry. `listDaemonOwnedConfigKeys()` is unchanged
  and still returns schema keys only.

### Fixed

- **A live agent could take over an inbound channel message and skip the
  conversation gate.** The handover path (`continued-live`) reached the spawn
  boundary without the gate's configuration in hand, so on all sixteen surface
  adapters a message landing in an already-running session started work
  immediately regardless of `conversationGate.mode`. The gate config now
  travels with the intent through the shared session broker.

- **A surface notice that was never sent reported itself delivered.** Eleven
  surfaces had no notice implementation at all, and the send path read a clean
  return as proof of delivery. A proposal was marked deliverable and left
  answerable while nothing had been sent, so the owner's next message, about
  anything, was matchable against a proposal they had never seen. Unsent now
  refuses at error level, naming the surface, the binding and the reason, and
  the proposal is dropped rather than left answerable.

- **The shipped daemon discarded every log line it produced.** The daemon
  entrypoint never called `configureActivityLogger`, so the logger had no sink
  and `~/.goodvibes/logs/` stayed empty, every failure above was invisible on
  a real machine for exactly this reason. The logger sink is now established as
  a boot guarantee during facade construction rather than by each entrypoint
  remembering.

- **An enabled channel surface that could not start did so silently.** A
  surface configured on but unstartable now reports at error with the surface,
  the reason it cannot start, and the action that would fix it.

- **`conversationGate.gatedSurfaces` was stored where the daemon never read
  it.** The key is an array, so it has no scalar `CONFIG_SCHEMA` entry and was
  invisible to every walk of the daemon-owned set: `set` routed it to the
  daemon store by prefix, while the config migration never moved it, the
  daemon-tier overlay never read it back, and a whole-config save never
  stripped it from the surface file. A machine could hold the gate's mode in
  the daemon store with its surface list stranded in a client silo. All four
  paths now walk `listDaemonOwnedConfigPaths()`.

- **A completed migration marker no longer hides a key promoted later.** The
  marker records the ownership set it covered, and a grown set re-runs the
  migration once, which is what carries `conversationGate.*` across on
  machines that migrated before it was daemon-owned.

### Changed

- `conversationGate.*` is daemon-owned. The daemon is the process that receives
  inbound channel messages, so it is the process that decides whether one
  becomes a conversation or a workstream. Left client-owned, a `mode` set from
  the TUI or the agent reported success, landed in that client's settings file,
  and changed nothing about what an inbound message did. Existing values are
  moved into `~/.goodvibes/daemon/settings.json` by the migration, which
  discloses every value it moved and every duplicate it discarded.

### Migration

No action required. Daemon-owned `conversationGate.*` values are relocated on
first start and the move is disclosed in the migration record next to the
daemon store. Consumers constructing `SharedSessionBroker` directly should pass
`conversationGateConfig` (their `ConfigManager`) so the gate's configuration is
honored on the live-agent handover path; without it the gate falls back to its
defaults.

## [1.15.0] - 2026-07-26

### Added

- **Triggers: watch something, and act when it changes.** `platform/triggers`
  adds three shapes over one supervision spine. An on-exit trigger watches a
  long-running command and runs the follow-up work when it finishes, with the
  command's exit status, signal and output tail carried into that work. A
  stream trigger watches a running command's output as it is produced and acts
  on the first line that matches, batching by line count and interval so a
  chatty process cannot flood a turn. A condition trigger runs a cheap check on
  a schedule with no model in the loop at all, keeps a small ring of past
  observations, and starts work only when the answer actually changes rather
  than on every poll.

  Everything a trigger runs is registered up front and pinned by digest, and
  on-exit commands are spawned from argv with no shell in between, so nothing
  in a watched command's output can become part of what runs next. Failing
  probes back off along a ladder and a repeatedly failing trigger is broken
  open with a stated reason instead of retrying forever.

  Off by default: `watchers.triggers.enabled` ships `false`, and nothing
  watches anything until it is turned on. Nineteen `watchers.triggers.*` keys
  configure supervision, batching, history retention and the failure ladder.

- **A paired phone is now a set of agent capabilities.** `platform/devices`
  defines the contract: either camera, the phone's screen, its location, its
  clipboard, and a small set of device commands (notification, link, buzz),
  carried over the existing peer transport as a new `device.capability` work
  type. It is a native contract, not an MCP server, and it is node-kind
  neutral by construction, a node announces which capability ids it
  implements, and nothing in the catalog branches on what KIND of node it is,
  so a native app node pairs and serves through the same code path as the web
  app node shipping first.

  Every capture and every effect asks the person before it runs. Choosing
  "always allow" on that prompt writes ONE durable grant for that one
  capability on that one phone, offered on every capability, front camera,
  screen capture, precise location and clipboard read included, listed and
  revocable through `devices.grants.list` / `devices.grants.revoke`. A revoked
  grant is deleted rather than flagged, and grants are re-read from disk on
  every request, so revoking one takes effect on the very next request from
  any surface.

  Both persisted stores do real recovery-time housekeeping: grants carry an
  age TTL and per-node/total count caps and are reaped when their node is gone
  or their record fails content validation; captures are kept 24 hours by
  default and are validated by re-hashing their bytes, so a torn or truncated
  file is reaped instead of served. Sweeps run at recovery AND on an interval,
  and every sweep writes an itemised disclosure of what it removed and why
  (`devices.housekeeping.run` returns the same report).

  Configured through the twelve `device.*` keys, each a shaped choice with a
  written purpose rather than an on/off toggle: `device.capabilities.mode`,
  `device.capabilities.allowAlwaysOffer`, `device.location.precision`,
  `device.clipboard.readMode`, `device.capture.retentionHours`, and the grant
  and node bounds.

- **Wake-word detection has platform support, and says plainly that it does
  not run yet.** `platform/voice/wake` carries the whole surface-independent
  half: the audio front end computed in code rather than downloaded, the
  buffering the published classifier was trained against, the patience and
  cooldown rules, checksum-pinned provisioning with its own recovery
  housekeeping, and a supervisor that latches off with a written reason after
  repeated crashes instead of restarting forever. The same engine runs in a
  daemon child process and in a browser tab, because it takes an inference
  session from its host rather than importing a runtime.

  Audio capture is deliberately not here, it is genuinely per-surface, and no
  surface supplies it yet. So `voice.wake.enabled` is off by default and its
  own description opens by saying that turning it on does nothing in this
  build, the setting is remembered for the release that adds capture, and the
  feature reports itself unavailable rather than pretending to listen. The
  classifier it will use shipped in 1.14.0. Twenty-five `voice.wake.*` keys
  configure models, thresholds, capture, restart policy and per-surface
  enablement.

- **A setting is now stored by the runtime that acts on it.** Every product used
  to write every key into its own file (`~/.goodvibes/agent/settings.json`,
  `~/.goodvibes/tui/settings.json`, …), but the daemon reads exactly one of
  them, so a Telegram bot username set from the agent reported success, landed
  in the agent's file, and configured nothing, because Telegram runs in the
  daemon. Keys now carry an owner. Anything the daemon executes unattended
  (chat surfaces, control-plane binding, watchers and triggers, device pairing
  and grants, local voice provisioning, delivery, at-rest retention) has one
  home in the daemon tier no matter which client edits it. Presentation and
  per-installation lifecycle stay local to each client, and that is the default,
  so adding a schema key never silently relocates an existing value. Setting a
  key reports back where it was actually persisted, which tier that is, and
  whether the daemon owns it, so a client can no longer claim success for a
  write that changed nothing.

- **Push registration refuses a subscription that could never receive a push.**
  Registration and delivery now judge endpoints and key material with one shared
  set of rules and one shared set of words. Previously registration only checked
  that the strings were non-empty while delivery checked the actual byte
  lengths, so a malformed key was accepted with a 200 and surfaced weeks later
  as a delivery failure; it is refused at the moment it is offered, with the
  reason, and never written to disk. Housekeeping removes only provably-dead
  records, a 404 or 410, repeated hard refusals, unusable key material, a torn
  record, and age alone expires nothing, so a device that still works is never
  reaped. The VAPID contact address is held to the same rule by the config gate
  and the signer, rather than an invalid one being signed into every message the
  daemon sends.

### Fixed

- **A conversation that had already written to you could get no reply.** Every
  channel surface built its reply directory only from optional configuration, a default chat id, a bot username, and their per-surface equivalents, so on
  an install where those were left blank the directory was empty, and an
  incoming message from a real conversation had no target to answer on. The
  directory is now built from the route bindings each adapter already writes on
  ingress, so any conversation that has ever sent a message is answerable with
  no configuration at all. The optional fields keep their real job: starting a
  conversation somewhere nobody has written from. One rule, applied identically
  across all fourteen surfaces.

- **`bg_output` returns output while a process is still running.** Background
  process output is collected as it is produced rather than assembled at exit,
  so asking a long-running process what it has printed so far now answers with
  what it has printed so far instead of nothing until it finishes.

- **A background command that timed out is now reported as finished even when
  it left a child behind.** A process's output pipe is inherited by everything
  it starts, so it signals end-of-output only when the last holder closes it. A
  timeout kill reaches the command itself, not the descendants it spawned, so
  for any command that left one running, the pipe stayed open and the process
  was never reported as done at all: `bg_status` showed it still running
  indefinitely and an on-exit trigger never fired. Whether a given command hit
  this depended on something as incidental as which `/bin/sh` the machine has,
  since some shells replace themselves with a single command and leave nothing
  behind. Completion now follows the process exiting. Output already written is
  still collected, and output that only a survivor is still producing no longer
  holds the result open.

- **A model's thinking no longer arrives as part of its answer.** An
  OpenAI-compatible endpoint's reasoning format describes which parameter it
  accepts on the REQUEST; it was also being applied to the RESPONSE, so an
  endpoint registered as taking no reasoning parameter had any returned
  reasoning folded into ordinary content. Cerebras returns reasoning on exactly
  that field, so its thinking became answer text, interleaved with the answer
  and past every visibility setting meant to control it. Reasoning returned on
  its own field is now carried on the reasoning channel, and reasoning wrapped
  in a tag inside the content stream is split out incrementally, so a tag that
  spans two chunks is not missed and no partial tag is shown. The split can
  never empty a reply: a model that writes nothing outside its reasoning still
  yields an answer.

- **A spent account is reported as a billing problem instead of retried as a
  rate limit.** Providers report an exhausted balance with wording, and often a
  status code, that the rate-limit path keyed off, so a condition that never
  clears by waiting was announced as "rate limited, retrying in 60s" three times
  over before failing. Both the retry decision and the error classifier now read
  the message, so an exhausted balance is reported once, in its own category,
  with guidance about credit rather than a countdown.

## [1.14.0] - 2026-07-25

### Added

- **The `hey goodvibes` wake-word classifier is published and pinned.** The
  model is hosted at the same append-only release tag as the voice engine
  bundles, in both onnx and TensorFlow Lite form, each with a checksum sidecar
  and a required attribution NOTICE. `WAKE_WORD_MODELS` pins the URL, byte size
  and sha256 of every artifact, and adopting a newer model is a one-line pin
  change rather than re-plumbing, an accent-diverse retrain is expected to
  replace this one.

  The manifest records a recommended detection threshold of **0.9**, not
  openWakeWord's shipped default of 0.5, which is too low for this phrase. It
  also records, as data rather than a footnote, that the recall figures come
  from synthetic speech: no human recording of the phrase exists yet, so
  recall has no real microphones behind it. The false-accept figures are
  measured on 81 hours of real human speech.

  This is the artifact, its pin, and its attribution only, the wake-word
  engine, config surface, provisioning flow and UI are not built yet. See
  `docs/wake-word-model.md`.

### Changed

- **A message from a channel no longer starts a workstream on its own.** An
  inbound message from ntfy, Telegram, Slack, or Home Assistant used to spawn an
  agent run directly. It now gets a conversational reply, and when the agent
  judges that the message warrants actual work it PROPOSES that work and waits
  for you to agree. The confirmation is answered on whatever channel the
  proposal arrived on, so a proposal made over Telegram is accepted over
  Telegram.

  Work you already authorized is unaffected and never re-asks: schedules,
  triggers, on-exit chains, generic webhooks, and a proposal you just agreed to
  were all authorized when they were set up. The terminal app is unchanged, you are sitting in front of it and typed the thing, so work starting is the
  expected outcome.

  The behavior is configurable. `propose` is the default described above;
  `confirm-all` asks before every agent run, including messages that read as
  pure chat, for a noisy or shared channel; `off` restores the previous
  behavior where an inbound message starts work immediately.

  Pending proposals are bounded, expire on their own, are validated when
  reloaded, and report what they dropped and why, so a proposal that vanished
  is never a mystery.

### Fixed

- **Notifications send what is new instead of the whole log.** A progress
  notification used to re-send the entire accumulated event log every time, so
  each update was longer than the last and mostly a repeat of it. Delivery now
  tracks which events have already been published and sends only the ones that
  have not, and an identical repeated message is suppressed rather than sent
  twice.
- **One inbound message can no longer start two agents.** The same message could
  reach the adapter over both a long-lived subscription and the webhook route,
  and each delivery ran the whole pipeline. Inbound messages are now
  de-duplicated across ingress paths by message id, with a bounded, expiring
  cache shared by every route.
- **The release pack gate works on npm 11 and newer.** `npm pack --json` used to
  emit an array of pack results and now emits an object keyed by package name.
  The gate read the first array element, so on a newer npm it got `undefined`
  and failed with an opaque error about a missing filename. It now accepts the
  array, bare-object and name-keyed shapes, and ignores `npm notice` chatter
  printed onto stdout by version-manager shims. CI pins node 22 and was never
  affected; a contributor on a newer npm was.
- **Notification links point somewhere reachable.** When the control plane is
  configured to bind every interface, a notification's click target could carry
  the wildcard bind address verbatim, so tapping it on a phone went nowhere.
  The link now carries the machine's own routable address on the network, and
  when there is no such address to use, the link is omitted rather than
  shipped broken. A loopback address is left alone, it is the shipped default
  and is correct for a notification clicked on the host itself.

## [1.13.1] - 2026-07-25

### Fixed

- **The append-only retention scheduler is reachable.** `RuntimeServices`
  requires an `appendOnlyRetentionScheduler`, but `AppendOnlyRetentionScheduler`
  and its options type were not exported from any public entry point in 1.13.0.
  A host that composes its own `RuntimeServices`, rather than taking the one
  `createRuntimeServices` builds, could not satisfy the interface at all, and
  so could not run the periodic sweep that release introduced. The class,
  `AppendOnlyRetentionSchedulerOptions` and `APPEND_ONLY_SWEEP_INTERVAL_MS` are
  now exported from the retention barrel, which means they arrive with the rest
  of `operations` from `@goodvibes/engine/platform/platform/runtime`.

## [1.13.0] - 2026-07-25

### Added

- **Telegram inbound.** The Telegram adapter now receives messages instead of
  only sending them. Polling mode keeps a persisted cursor, so a restart
  resumes from the last update it handled rather than replaying or skipping.
  Webhook mode registers and serves an endpoint instead. The two modes are
  mutually exclusive by construction, configuring both is rejected rather
  than silently running one of them. `/start`, `/help` and `/stop` are handled
  as commands rather than forwarded into the conversation as chat text.
- **Per-model reasoning effort.** Effort is now two distinct values: the level
  held in configuration (what the operator asked for) and the effective level
  the current model can actually deliver. The effective level carries
  provenance, so a caller can tell whether it reflects the request or a model
  ceiling.
- **Persisted-state housekeeping.** Session and orchestration stores expose a
  recovery-time housekeeping pass that reaps stale records, bounds growth, and
  reports what it removed rather than silently discarding it.

### Changed

- **Reasoning effort no longer ratchets down permanently.** Selecting a model
  that cannot honor the configured effort level no longer rewrites
  configuration. The configured level is preserved and restored as soon as a
  capable model is selected again. Previously a single low-capability model
  permanently lowered the level for every later session.
- **Persisted-state validation checks content, not existence.** Recovery
  decisions are made from the record's actual contents; a present-but-unusable
  file is no longer treated as valid state.

### Fixed

- **Telegram bot tokens resolve secret references.** A token configured as a
  secret reference is now resolved before the API call. Previously the literal
  reference string was sent to Telegram, so every request failed to
  authenticate.
- **Config writes during watcher startup are no longer lost.** A configuration
  file change that landed in the window while the watcher was still starting
  up was dropped. The change is now picked up.
- **A torn migration marker no longer strands legacy session data.** An
  interrupted migration left a marker that made the migration look complete
  while the legacy data was still unmigrated, hiding those sessions. The
  marker is now written so that an interruption leaves the migration
  resumable.

## [1.12.1] - 2026-07-24

### Fixed

- **Recovery offers respect live writers.** A snapshot whose file was written
  within the last 90 seconds is being actively maintained by a running
  process, including one on an older build or another product, and is no
  longer offered as an orphaned crash at boot. The explicit per-session probe
  (`checkRecoveryForSession`) still answers honestly about live sessions.
- **Snapshot retirement is exact.** `consumeRecovery` and `removeRecoveryPoint`
  retire precisely the snapshot that was offered or loaded, in whichever
  directory it lives (scoped or legacy shared), and never bulk-clear a
  directory.

## [1.12.0] - 2026-07-24

### Added

- **Declare-once product storage surfaces.** `createSessionSurface({ surfaceRoot,
  workingDirectory, homeDirectory })` returns a `SessionSurface` from which
  session stores, the last-session pointer, recovery snapshots, retention
  sweep roots, KV state, and workspace checkpoint locations all derive.
  Session-persistence functions, `SessionManager`, `WorkspaceCheckpointManager`,
  and the integration helpers accept `{ surface }`; the loose per-call scope
  options keep working with a one-time deprecation warning, and mixing the two
  forms is a compile error. A marker-guarded one-time migration copies the
  legacy pointer forward, relocates flat agent journals, and adopts a legacy
  checkpoint store with an on-disk disclosure marker.
- **Ask-then-retire recovery lifecycle.** `consumeRecovery` (load-then-delete of
  exactly the identified snapshot), `removeRecoveryPoint` (user-driven discard),
  and `checkRecoveryForSession` (does a named session hold unsaved crash data
  newer than its store). Offers now use per-session supersession, a snapshot is
  live while newer than its own session's durable store, so unrelated session
  activity can no longer bury crash data; the global pointer mtime is no longer
  consulted.
- **Cross-process checkpoint lock.** Workspace checkpoint git operations are
  serialized across processes: populated-create via hardlink (no zero-byte
  publish window), mtime refresh while held, ticket-serialized stale takeover
  by atomic rename, ownership-verified release, and same-process FIFO queueing.
  Validated by an eight-process contention harness (zero overlaps across
  6,400+ critical sections).

### Fixed

- **User-saved sessions never expire.** `SessionMeta.saveSource` ('user' | 'auto',
  sticky once 'user') exempts explicitly saved conversations from retention;
  files without the field are treated as user-saved. The agent-journal sweep is
  content-verified so a conversation whose name merely looks like a journal can
  never be swept or relocated.
- **Retention sweeps the directories that are actually written**: recovery
  snapshots (workspace-scoped), agent journals under sessions/agents/, and the
  dead legacy event store; every reclaim logs a disclosure line.
- **KV state** gains a surface scope with dual-read of the legacy directory and
  tolerance for corrupt legacy files (treated as absent, logged once).

## [1.11.4] - 2026-07-17

### Fixed

- **Secrets store key-mismatch class closed.** Keyfile generation is exclusive
  (a process losing the creation race adopts the winner's key instead of
  caching a private one); every store write revalidates the cached key against
  the keyfile and refuses to encrypt on mismatch (restoring a missing keyfile
  from the cached key); and store envelopes now record the writing key's
  fingerprint, so a mismatched store reads back as "written with key X,
  current keyfile is Y" instead of a bare authentication failure. Additive and
  backward compatible: stores without the fingerprint decrypt exactly as
  before and the store format version is unchanged.

## [1.11.3] - 2026-07-17

### Fixed

- **Missing hooks file no longer logs an error.** `HookDispatcher.loadFromFile`
  skips cleanly (debug log) when the hooks file does not exist. An absent
  `hooks.json` is the normal state for most installs and previously produced a
  WARN (permission probe) + ERROR (read failure) pair on every startup.
- **Error summaries keep redaction tokens.** The error-summary JSON stripper no
  longer eats `[REDACTED*]` placeholders, which turned redacted paths like
  `/home/[REDACTED]/hooks.json` into the misleading `/home/ /hooks.json` in logs.
- **`publish-package` resolves tarball paths to absolute.** npm parses a bare
  relative `dir/pkg.tgz` as a GitHub owner/repo spec; caller-supplied relative
  paths are now resolved before they reach the npm argv (closes the hardening
  item deferred from 1.11.2).

### Added

- **`COMPACTION_HANDOFF_HEADER` export (platform/core).** The mandatory first
  line of every compaction-continuation message is now exported so transcript
  renderers can recognize the compactor-authored user message and fold it
  instead of re-printing the full re-injected instruction wall after every
  automatic compaction.

## [1.11.2] - 2026-07-17

### Added

- **The SDK now carries the toolchain.** `@goodvibes/engine/platform` declares
  `@goodvibes/engine/toolchain` as a runtime dependency, so installing the SDK
  installs the shared CI/CD toolchain as well. Consumer repos can drop their
  separate toolchain pin and rely on the one the SDK brings.
- **Zero-touch releases (auto-tag on green).** CI gains a final `auto-release`
  job that runs only after every gating job is green on a push to `main`. When
  the release commit's version has no tag yet, it creates the annotated
  `v<version>` tag at that commit and dispatches the release workflow at the tag
  ref with `mode=release`, no human step between a merged release commit and a
  published release. A tag that already exists is a logged no-op, and the manual
  tag-push path is unchanged for redos. The release workflow gains a `mode`
  input (`dry-run` | `release`, default `dry-run`); every job previously gated to
  a tag push now also runs for a `mode=release` dispatch, while the dry-run job
  is fenced to a non-release dispatch so it can never publish.
- **`reusable-npm-publish.yml` gains a prebuilt-tarball publish mode.** A new
  optional `tarball-artifact` input downloads a packed `.tgz` into
  `./release-tarball/` before publishing, for repos whose npm bytes come from a
  separate pack job. With no `tarball-artifact` the default pack-and-publish-cwd
  behavior is byte-identical.

### Fixed

- **`publish-package` can publish a prebuilt tarball (`--tarball <path>`).** When
  set, the tool publishes the given `.tgz` (`npm publish <path>`) instead of
  packing the current directory, while keeping the already-published skip, the
  propagation poll, and a dry-run that verifies the staged tarball is present.
  A missing or non-`.tgz` path is rejected up front (exit 2) so a broken
  pack→publish handoff fails loudly. This is the fix for consumers, such as the
  agent, which bundles a runtime before packing, whose published bytes are
  produced by a pack job rather than a bare checkout, so the publish must ship
  the staged artifact.

## [1.11.1] - 2026-07-17

### Fixed

- **`@goodvibes/engine/toolchain` gains a dispatcher bin named after the
  package (`goodvibes-toolchain`).** `bunx @goodvibes/engine/toolchain <tool>`
  resolves the bin whose name matches the package's final path segment; with
  only the eleven `goodvibes-*` tool bins exposed, bunx silently fell back to
  the FIRST bin in the map (engine-pin-gate) and ran it with the intended tool
  name as a stray argument, crashing release-verify in checkout-less
  workspaces and, worse, capable of "passing" while running the wrong tool
  where a toolchain config exists. The dispatcher accepts bare
  (`per-job-green`) and prefixed (`goodvibes-per-job-green`) tool names, so
  every existing invocation string now reaches the intended tool; all eleven
  direct bins are unchanged, and the dispatcher sits first in the bin map so a
  first-bin fallback also lands on it.

## [1.11.0] - 2026-07-16

### Added

- **`@goodvibes/engine/toolchain`, a shared CI/CD toolchain package (the 11th
  workspace package).** The release, publish, and verification scripts that
  previously lived as 2–3 parallel copies across the GoodVibes repos now have one
  published home. Each tool, `engine-pin-gate`, `build-binaries`, `release-cut`,
  `coverage-gate`, `verification-ledger`, `post-build-smoke`,
  `package-install-check`, `publish-package`, `per-job-green`, `changelog-gate`,
  `sha256sums`, ships as a policy function with injectable I/O plus a thin CLI
  (`bin`) entry. Repo-specific values are supplied by a documented
  `toolchain.config.json` contract (see `docs/release-and-publishing.md`);
  behavior lives in the package. Consumers dev-depend on it.
- **Reusable GitHub workflows (`workflow_call`), hosted here and consumed
  cross-repo.** `reusable-release-verify.yml` verifies a commit's push-CI run is
  per-job green by reference (the toolchain `per-job-green` tool, with a
  503-resilient check-suites fallback) and emits the run id + head SHA;
  `reusable-npm-publish.yml` (provenance + propagation poll),
  `reusable-gh-release.yml` (changelog excerpt + `SHA256SUMS`), and
  `reusable-binary-matrix.yml` (build-binaries + post-build-smoke) round out the
  set. The composite setup action gains a single-source `bun-version` input.

### Changed

- **CI builds once; the platform matrix and eval gate restore that artifact.**
  `ci.yml` no longer rebuilds the workspace inside each matrix leg and the eval
  gate, they restore the single `build` job's `workspace-build-output`. Gate
  coverage is unchanged.
- **The SDK release is now by reference.** `release.yml` replaces the
  ~45-minute `validate-release` re-run with `reusable-release-verify` plus an
  artifact-integrity handoff: `publish-npm` restores the CI build for the
  recorded run id and asserts its head SHA equals the tagged SHA before
  publishing. `verify-tag-version`, the SBOM release, provenance publish,
  empty-or-complete verification, the propagation poll, and the GitHub release
  are all preserved.

## [1.10.1] - 2026-07-16

### Added

- **A stable public name for the full runtime-services interface.** Apps that
  compose their own runtime services (rather than letting the SDK build them)
  need to name the complete runtime-services type. The previous release narrowed
  the foundation-clients options to a small slice of that interface, which
  removed the only public name for the whole thing and forced consumers to
  re-derive it from the position of an argument in a function signature, a
  fragile anchor. The full interface is now exported by name as `RuntimeServices`
  from the runtime bootstrap surface (`@goodvibes/engine/platform/platform/runtime`,
  the `bootstrap` namespace), alongside the existing narrow
  `RuntimeFoundationServicesSlice`.
- **The managed local-voice setup service is now importable on its own.** The
  daemon composes its local-voice install-and-status service from a single
  factory, but that factory had no import path of its own, so an app composing
  its own runtime had to rebuild it from lower-level pieces. It is now published
  at `@goodvibes/engine/platform/platform/runtime/voice-setup` (`createVoiceSetupService`),
  so a consumer constructs the exact same service the daemon does, with its
  provisioner and status-read seams injected, instead of duplicating the wiring.

## [1.10.0] - 2026-07-16

### Added

- **Local voice now installs itself in one act, with a default voice and speech
  engine, nothing downloads until you ask.** A new managed setup downloads and
  checksum-verifies the piper text-to-speech engine and a good default voice
  into a goodvibes-managed folder, then points the local-voice settings at them
  so speech works immediately, without any manual path configuration. It never
  overwrites a setting you already customized, it is resumable (re-running skips
  anything already installed and verified), and every state is honest: a
  size-labeled offer before you start, a clear message on a failed or
  checksum-mismatched download (which keeps nothing), and an honest
  "not available on this platform" where no verified build exists. Local
  speech-to-text is managed too: whisper.cpp ships no official prebuilt binary,
  so goodvibes builds it reproducibly (static, portable, smoke-verified) and
  pins the exact artifact per platform; setup installs it with the same
  checksum-verified, atomic discipline along with a default recognition model,
  and points the local-voice settings at both. Where the pinned bundle is not
  yet hosted, setup says so honestly and accepts the identical artifact placed
  locally (it must match the pin byte-for-byte). Installs are version-aware:
  when a newer pinned engine ships, re-running setup replaces the old binary
  atomically instead of silently keeping it, and the engine's failure state is
  cleared so the fresh install is retried immediately. Two reads/actions expose
  it: `voice.local.status` and `voice.local.install`.
- **The daemon now watches its own memory and defends against runaway growth.**
  A memory governor samples the daemon's memory use on an interval and, as it
  approaches a budget, sheds memory in stages: trim caches and run garbage
  collection, then flush caches and pause deferrable background work (knowledge
  self-improvement, memory consolidation, and code-index reindex all honor the
  pause), then refuse new expensive work with an honest message. If memory keeps
  climbing after a full flush, a genuine leak, it writes a diagnostic receipt
  and exits cleanly so a supervisor restarts it fresh, instead of being killed
  at the edge of running the machine out of memory. Every cache the daemon keeps
  is registered so the governor can see and shrink it, and a new `ops.memory`
  read serves the live state (tier, budget, memory use, per-cache footprints,
  paused jobs, tripwire status). New settings, with their defaults:
  `memory.budgetMb` (default `0` = auto: the smaller of 25% of system RAM or
  4096 MB), `memory.tier.elevatedPct` (`60`), `memory.tier.highPct` (`80`),
  `memory.tier.criticalPct` (`95`), `memory.tripwire.rateMbPerSec` (`25`), and
  `memory.tripwire.sustainSec` (`60`).
- **Local speech-to-text is now available out of the box on Linux x86_64.** The
  goodvibes-built whisper.cpp bundle is hosted, so `voice.local.install`
  downloads, checksum-verifies, and installs the speech engine and its default
  model with no manual build, verified end to end (download, verify, extract,
  transcribe). Voice engine bundles live at a single append-only release tag
  with a checksum sidecar per asset; other platforms report "unsupported"
  honestly until their bundle is published there. A new setting,
  `memory.hardLimitPct` (default `90`), adds an absolute-memory backstop
  anchored to the machine's real kill line, the daemon's own service/container
  memory limit where one applies, else physical RAM.
- **Voice install progress is visible while it runs.** `voice.local.install` is
  a plain request/response call, so surfaces could only show a spinner during
  the ~209MB download. `voice.local.status` now carries an `installInProgress`
  section while, and only while, an install is running: per-component progress
  (name, phase: download/verify/extract, byte sizes where known), fed by the
  installer's own progress events. Surfaces simply poll status during an
  install to render real progress; a second concurrent install call still joins
  the one in-flight run. No new streaming machinery. (Note for surface authors:
  labeling the STT `bundle-unavailable` state as "not yet published" is an
  accurate reading, the wire enum name is unchanged.)
- **Product-generated macOS launchd service files now carry a provenance key.**
  Because launchd has no description field, a `GoodVibesManagedBy` entry (a
  stable marker plus the service description) is written into every plist
  goodvibes generates, so a managed service file is identifiable as ours.

### Fixed

- **Concurrent daemon calls over the local network are now capped and can never
  pin memory without bound.** The socket path surfaces use to invoke daemon
  methods refused nothing before: a burst of calls retained one
  credential-carrying request context each without limit, and a call that hit a
  live event-stream endpoint buffered its endless response forever. Calls are
  now capped in flight for their FULL lifetime including response reading
  (beyond the cap they get an honest "busy, retry shortly" answer), responses
  are size-bounded, event-stream endpoints refuse the call shape with a clear
  message and tear down cleanly, and events to a stalled client are dropped
  (counted) instead of growing the socket buffer without bound. The failed-call
  retry path also genuinely releases the failed request during the token-refresh
  window now.
- **The daemon's memory self-defense acts instead of just observing.** Cache
  registrations reclaim real memory when trimmed (knowledge run history,
  session relay buckets, the event replay buffer), the "refuse expensive work
  under critical pressure" promise is enforced at the expensive entry points
  (knowledge runs, ingestion, reindex, consolidation, code indexing) with clear
  refusal reasons, the leak-detector exit flushes state and writes its
  diagnostic receipt even on a fresh install, the memory budget respects
  container/service memory limits, misordered pressure thresholds are rejected
  at startup with a clear error, the leak detector measures recent growth (so a
  slow-starting leak on a long-running daemon is still caught quickly), and a
  pause takes effect immediately - queued and in-flight background work stops
  at the next safe point instead of running through the pressure.
- **Background knowledge work can no longer stampede.** Every trigger routes
  through one governed scheduler: a burst across many distinct files collapses
  into a single sweep instead of hundreds of parallel runs, a repair request
  arriving during the quiet-period backoff with concrete evidence runs instead
  of being silently dropped (and merged requests keep their targets), the
  per-run history is bounded on disk and in memory, and full-store scans are
  single-pass with breathing room for other work.
- **A control-plane relay leak that could grow the daemon's memory without
  bound.** Requests tunneled to the daemon over the relay, each carrying its
  authorization header, and the secure channels behind them are now capped and
  released after delivery: too many open channels evict the coldest one, and a
  backlog of in-flight requests is refused with an honest "overloaded" response
  instead of piling up in memory. The 401 auto-refresh retry path also releases
  the failed request promptly so a burst of retries can't pin memory.
- **A background knowledge-improvement task that could spin in a tight loop.**
  After a burst of edits triggered knowledge enrichment, the follow-up
  self-improvement work could reschedule itself immediately over and over. It
  now waits a real minimum delay, collapses a burst of triggers into a single
  pending run, and, when a run finds nothing left to improve, stops
  rescheduling and falls back to the normal hourly pass. A single run also no
  longer loads the entire knowledge store into memory at once; it reads in
  bounded pages.
- **Interrupted voice-model downloads are no longer used.** A voice model
  (piper/kokoro `.onnx`) is now downloaded to a temporary file and only moved
  into place after its size and file signature check out, so a download cut
  short can never leave a truncated model that the speech engine would choke on.
  A failed download is cleaned up and reported honestly.
- **The local text-to-speech engine fails honestly instead of crash-looping.**
  When the installed piper/onnxruntime can't load a voice model on this host
  (for example, the model is newer than the engine supports), the provider now
  detects the hard failure on the first attempt and reports one clear,
  actionable "engine unavailable" state, what failed and what to check, instead of re-invoking the engine for every chunk and producing a storm of
  crashes. Reconfiguring the engine or model clears the state and retries.
- **The memory self-defense now also catches a SLOW leak and a service memory
  cap.** A leak too gradual to trip the growth-rate detector would previously
  ride all the way to a kernel out-of-memory kill with no receipt; an
  absolute-memory backstop now writes a diagnostic receipt and exits cleanly
  just before the machine's real kill line, 90% of the daemon's own
  service/container memory limit where one applies, else 90% of physical RAM
  (`memory.hardLimitPct`, default `90`). The backstop is deliberately anchored
  to that kill line and not to the (intentionally small) memory budget: a
  daemon with a large but stable, healthy working set above the budget on a
  big-memory host stays alive at the critical tier, refusing new expensive
  work, rather than being restarted in a loop while most of the machine's
  memory sits free. The budget also now honors a systemd `MemoryMax=` limit set
  on the daemon's own service unit (not just a container's), and the leak-exit's
  state snapshots run without being able to block the exit on a stalled disk.
- **Local speech-to-text updates apply honestly and never freeze behind a false
  version stamp.** A locally-provided engine archive is now verified against the
  pinned checksum BEFORE it is unpacked, so a stale or mismatched archive is
  never installed and then recorded as the new version; a mismatched archive is
  reported explicitly. A re-install whose speech-to-text half fails now keeps the
  recorded engine/model versions instead of erasing them, so a later correct
  update still applies. The default recognition model is pinned to an immutable
  source revision, so an upstream change can't break fresh installs.
- **A local web surface announcement no longer misstates its reach.** When the
  web host mode is an unrecognized or oddly-cased value, the daemon serves
  loopback-only under a safe default; the startup announcement now says the value
  was unrecognized and the surface serves this machine only, instead of printing
  a bare address that could read as a live network binding.

## [1.9.0] - 2026-07-14

### Added

- **The fix phase runs as a planned task graph.** A failing review no longer
  hands one fixer a prompt: findings parse into typed tasks with dependency
  edges feeding the one workstream engine, parallel where files allow, each
  task adversarially re-reviewed, and the merged result re-tested against the
  original ask. Surfaces render the graph via `fleet.graph.get` (nodes, edges,
  and the elastic-pool state), and an elastic pool spawns an agent for a ready
  task when none is free, all under the one fleet ceiling.
- **The fleet observes externally-launched coding agents on the host.**
  Claude Code / Codex sessions the daemon did not spawn or host are found by
  read-only process-table detection and listed as `observed-external` rows
  carrying an honest external kind, pid, working directory, start time, and
  CPU-based liveness (active/quiet, never claiming quiet is proof of idle).
  They are observed, not owned: they never count against `fleet.maxSize`, and
  stop is never offered. Steering rides whatever channel the foreign session
  genuinely exposes, a tmux pane, via send-keys, as a drill-in capability
  (`fleet.observed.steer`); where no channel exists the row says so instead of
  offering a dead action. Detection is opt-in at the daemon and degrades to a
  quiet empty set.
- **Third-party coding agents run as hosted daemon sessions.** Claude Code,
  Codex, and opencode connect over the Agent Client Protocol and appear as
  first-class fleet rows: steerable (the next prompt), stoppable, and their
  permission asks route through the shared approval machinery like any native
  ask.
- **Sleep ownership.** While real work runs the daemon holds an idle+sleep
  inhibitor (named holds, honest "held because X" state, a hard time cap so a
  wedged hold cannot pin the host forever); on the sleep edge it checkpoints,
  and on wake it re-arms timers and delivers missed receipts. The owner
  keep-awake toggle survives surface closes, states the lid-switch split
  honestly where the OS refuses that class, and applies live on a config
  change.
- **Local voice engines.** whisper.cpp / faster-whisper STT and piper / kokoro
  TTS run as free local peers beside the premium provider route, selected by
  the `voice.local.*` settings.
- **Per-tool cancel and editable queued messages.** A single in-flight tool
  call can be cancelled without killing the turn (`sessions.toolCalls.cancel`),
  and messages queued mid-turn can be listed, edited, and deleted before the
  model sees them (`sessions.queuedMessages.*`).
- **Memory consolidation actually runs.** The daemon (the memory store's
  single writer) drives the consolidation pass at idle with a slow scheduled
  fallback: reversible merges and never-referenced decay just happen with
  retained receipts; judgment outcomes (contradictions, cross-scope
  duplicates) become review-queue entries a human resolves, and the receipts
  plus pending proposals are served over `memory.consolidation.receipts`.
- **CI watches mint themselves and retire.** A push seam registers the watch,
  the daemon polls it, a red run offers the fix through the approval
  machinery, and the watch retires once its terminal verdict is delivered.
- **Per-device pairing tokens and a one-pass hand-off.** Pairing tokens are
  per-device and individually revocable, and a hand-off bundle moves a pairing
  to a new device in one pass.
- **Plain http on the LAN is a supported posture.** LAN access over http is
  labeled, not walled; the recommended https path is tailscale serve, which
  terminates TLS with tailscale's own certificates. The daemon never mints
  certificates, the certificate-minting helper was removed outright.
- **A block on a human escalates past an attached surface.** A turn blocked
  too long on an approval or input escalates to push delivery even when a
  surface is attached, on a configurable grace, with bounded follow-ups.
- **Missed automation runs become records, and schedules reconcile.** A run
  the host slept through lands as an honest missed-run record delivered
  through the job's own path, schedules reconcile automatically on wake, and
  the runs source reads incrementally from a moment.
- **Memory-injection provenance rides the turn wire.** TURN_COMPLETED carries
  the turn's memory-sourced injected record ids as
  `metadata.memory.recordIds`, the documented surface convention, with
  honest absence when nothing memory-sourced landed.

### Changed

- **`orchestration.maxActiveAgents` is now `fleet.maxSize`** ("Maximum fleet
  size"), the ONE ceiling on agents the daemon is responsible for: native
  spawned agents, hosted third-party agents, and elastic fix-task agents all
  count against it; merely observed external agents never do. **Migration:**
  an existing `orchestration.maxActiveAgents` value moves onto the new key
  invisibly at first load, with a one-line rename receipt on the announce-once
  queue; spawn refusals name the new key.
- **The WRFC reviewer verifies the contract, not the activity.** The reviewer
  derives an acceptance checklist from the original task, independently
  exercises the deliverable, and scores against that checklist, structural
  evidence (compilation, hashes, diffs, the engineer's own report) is
  supporting material only. The checklist gate is deterministic on BOTH review
  paths: any unverified item blocks a pass whatever the score, and an
  absent/empty checklist blocks (a review that records nothing verified
  cannot pass).
- **Config writes persist only user-set keys.** `save()` no longer freezes
  every default onto disk; previously-frozen defaults are stripped once by an
  invisible migration, external settings edits apply live through the config
  watcher (now wired at the composition root), and the shared activity log
  rotates at a size cap. Per-session crash snapshots restore silently with a
  one-line receipt, and every append-only store the platform writes, session
  journals, the activity log, telemetry ledgers, recovery snapshots, has a
  registered retention owner swept at startup.

### Fixed

- **Power holds can never outlive their owner.** Process exit and signals
  release every held inhibitor; the daemon releases holds on a real stop; and
  inhibitors are stamped with the owning pid so a crashed process's orphans
  are reaped at the next start instead of blocking host sleep forever.
- **Long-running and repeated sessions no longer accumulate orphaned system-bus
  watcher processes.** The sleep-edge watcher (a read-only `dbus-monitor`
  subscription to logind's PrepareForSleep signal) now dies with the process
  that started it: every watcher is tracked and killed on exit and on
  interrupt/terminate signals, is stamped with its owner pid so a crashed
  owner's watcher is reaped at the next start, and is spawned through an
  injectable seam so tests never launch a real one. Previously each start left
  a watcher behind; over many restarts they could pile up and exhaust the
  desktop's per-user D-Bus connection quota, cutting every process of that user
  off from the system bus.
- **The published ConfigKey union matched the schema domains again** (23 keys
  across `checkin.*`, `learning.consolidation.*`, `power.*`, `voice.local.*`,
  and `fleet.maxSize` had schema definitions but no typed entries), and a
  fail-closed gate now derives the key set from the schema domains so the
  drift class cannot return.
- **Three phantom exports closed**, `./platform/power`, `./platform/relay`,
  and `./platform/version` are declared in the package exports map, and
  `MemoryConsolidationScheduler` is re-exported from `./platform/state`, so
  consumer composition roots stop deep-pathing and fork-mirroring.
- **SSE streams outlive quiet periods** with a self-healing heartbeat, push
  subscriptions self-heal via device-identity reconcile with bounded-retry
  pruning, and a self-promoted service unit's ExecStart matches how the
  process was really started.

## [1.8.0] - 2026-07-13

### Added

- **Interactive commands answer their own terminal prompts through the
  approval flow.** A running command that stops on a terminal prompt (the
  "Ok to proceed?" class) now surfaces that prompt through the same approval
  machinery as a permission ask: your typed answer feeds the still-running
  command, and an unanswered prompt times out honestly with the prompt text
  on the result, no more silently wedged interactive commands.
- **Fleet nodes carry a headline and a stall tell.** Every fleet node
  exposes a one-line headline derived from its task/phase identity (never
  model output) and a quiet-too-long stall marker computed from timestamps,
  so every surface renders the same at-a-glance state without deriving it.
- **Finished work pushes by default.** Terminal fleet transitions
  (run-level kinds) push a completion notification to every paired target
  with zero setup, de-duped per node; per-class notification toggles
  (approval / needs-input / completion, default on, read live) exist only
  to silence a class.
- **CI watches poll themselves and offer the fix.** Registered CI watches
  are polled by the daemon on a configurable cadence (15s floor, overlap
  guarded); a red run raises a "fix this?" offer through the approval
  machinery whose acceptance starts a fix session seeded with the failing
  jobs' logs, and a watch retires once its terminal verdict is delivered.
- **A one-command service install.** `goodvibes-daemon --install-service`
  writes the service unit and prints the follow-up commands, and
  standalone spawned daemons now promote themselves to a supervised
  service at their first idle moment (`service.enabled=false` keeps them
  session-only), so the survives-reboots step stops being homework.

- **Chat channels are owner-gated, and the owner's reply resolves pending
  asks.** Each chat surface keeps a per-surface owner allowlist that seeds
  itself: the first identified sender becomes the owner (pairing the channel
  proves it by messaging first); unknown senders are denied before any route
  binding or session submit, with one log line per ignored message. A paired
  owner can approve, deny, or steer a pending permission ask by replying
  with an explicit verb (approve/yes/allow, deny/no/reject), the reply
  resolves through the same approval broker every surface uses, the
  trailing text is delivered to the model as the decision's reason (deny
  guidance steers instead of behaving as a bare deny; approve text steers
  the running turn), non-verb text flows through as a normal message, and
  ambiguous multi-ask situations are left alone rather than guessed.
- **The chat-channel family defaults on behind that gate.** With the owner
  allowlist in place, route binding, the delivery engine, and the Slack,
  Discord, ntfy, webhook, and Home Assistant surfaces enable by default
  (each remains a real per-surface setting that can be turned off); the web
  surface, automation domain, watcher framework, and service management
  keep their separately-conditioned defaults.
- **Live model discovery for Amazon Bedrock, Anthropic Vertex, and GitHub
  Copilot.** The last three statically-listed providers now fetch their
  model lists live using their already-configured credentials (Bedrock's
  foundation-model listing via the same signing path as chat; Vertex's
  publisher-model listing via the same ADC path; Copilot's models listing
  on the chat host, its previous "no listing endpoint" claim was verified
  false for this auth mode). The packaged lists remain as dated offline
  fallbacks; a failed fetch logs and falls back, never breaks the provider.
- **CI fix-sessions start with the real logs and announce their id.** A red
  watch's fix-session brief now contains the failing jobs' actual log text
  (tail-bounded per job, capped in job count) instead of a pointer, and the
  started session's id reaches surfaces: on the verb result for auto-start
  watches, and via a follow-up channel notification (a machine-readable
  sessionId line) on both the auto and accepted-offer paths, so a surface
  can open or attach the session. When the acceptance came from an approval
  card, the started id is ALSO stamped onto the resolved approval record
  (`fixSessionId`, published live through the broker), so the surface that
  accepted has an in-process handle to jump straight to the session, denied offers are never stamped.
- **Feature announcements reach surfaces.** Announce-once lines (the web
  surface URL, the first contained exec run) now queue for delivery and
  ride the explicitly-consuming daemon status receipts read, so a surface
  attaching later renders them instead of them living only in the daemon
  log, still exactly once per install. The automation
  create-your-first-routine copy now actually ships: the jobs list carries
  an emptyState block while automation is enabled with zero routines.
- **Workspace registrations carry provenance.** Each registered root can
  record which surface/flow wrote it (`origin`) and whether it is in scope
  for automatic checkpoints (`checkpointEligible`, absent means NO), so
  one surface registering a workspace never silently widens another
  consumer's checkpoint scope. Re-registering an existing root with the
  flag upgrades it (how the checkpoint-owning consumer stamps its roots on
  boot); a plain re-registration never strips a stamp.

- **Model pricing is tracked, current, and actually used.** One pricing
  resolver per (provider, model): a user-set manual price
  (`pricing.modelPrices` config key, applied live) always wins, then a
  registration-supplied price on custom providers/models, then the
  provider's own machine-readable pricing (OpenRouter, aihubmix, and the
  Vercel AI gateway serve rates in their /models payloads, fetched on the
  same 24h TTL discipline as model lists, cache read/write rates included),
  then the models.dev catalog entry for that exact provider+model (dated),
  then honest UNKNOWN, never $0, never inferred-free. `costUsdCents` (plus
  a `costSource` stamp) is now computed from actuals at every
  LLM_RESPONSE_RECEIVED emit site; `priceUsage`, the cost-attribution verbs,
  and orchestration dollar budgets all price through the same resolver, so a
  dollar budget triggers on ANY resolvable model's actuals and reports its
  unpriced blind spot.
- **Approval decisions persist and generalize; deny is feedback.** Every ask
  carries remember-tier options (exact command / command class / edits under
  a path / whole tool / session). A generalizing decision writes a durable
  user-origin rule consulted before ever prompting (and folded into the
  policy engine); rules survive restart and are listable/deletable via the
  new `permissions.rules.list` / `permissions.rules.delete` verbs. Duplicate
  in-flight asks coalesce to one prompt; a remembered decision sweeps queued
  asks it covers. A denial resolves the tool call with the structured
  user-declined result, including the user's optional reason, in a
  continuing turn.
- **One request-time credential chain with live re-registration.** Provider
  keys resolve env → secrets store → subscription accounts; writing,
  rotating, or deleting a secret re-registers the affected providers in the
  same process (no restart anywhere). Every provider must declare its
  credential authority at registration (fail-closed, like the model-source
  contract), and provider-account `recommendedActions` are now structured
  `{ description, command? }` objects a surface can execute directly.
- **Public export paths for consumer-vendored modules:**
  `platform/runtime/feature-announcements`,
  `platform/runtime/permissions/localhost-fetch-approval`, and the shared
  bare-model-id resolver via `platform/providers`.
- **More public export paths consumers were fork-mirroring or casting
  around:** `platform/state/store-snapshots` (StoreSnapshotScheduler +
  snapshot/restore/list helpers, with the RetentionPolicy / SnapshotPruner /
  RetentionClass pieces they compose) and
  `platform/runtime/permissions/exec-prompt-wiring`
  (buildExecPromptAnswerHandler + its ask/answer/deps types). The
  `platform/control-plane` barrel now also exports
  `buildSharedSessionAgentSpawnRoutingInput` (+ its
  `SharedSessionAgentSpawnRoutingInput` type) and
  `hasFreshSurfaceParticipant` + `SURFACE_ROUTE_FRESHNESS_MS`, so surfaces
  derive spawn routing and surface presence from the SDK instead of
  re-implementing them.
- **Update lifecycle export paths:** `platform/runtime/self-update` (release
  artifact resolution, checksum verification, version banding),
  `platform/daemon/auto-updater` (DaemonAutoUpdater), and
  `platform/daemon/receipts` (DaemonReceiptStore), with an export-map
  resolution test that imports every new subpath through the package name,
  proving each against the committed manifest rather than just compilation.

### Changed

- **The keyless default is honest.** Provider readiness is derived from the
  registered auth state, onboarding copy is generated from that state (a
  false "works without a key" promise is structurally unwritable), keyless
  claims on auth-required providers are red-flagged, and an unconfigured
  compat provider refuses chat before the wire instead of dead-ending in a
  401.
- **Worktree eviction never destroys work.** When the kept-worktree cap
  evicts an orchestration item's worktree, dirty state is committed onto
  the item's branch first and the branch survives, only the directory is
  removed, and the eviction event names the branch and preservation commit.
- **Bare configured model ids resolve instead of lecturing.** A bare
  `provider.model` value now resolves through the same shared resolver as
  every other entry point (unique ids auto-qualify; ambiguous ids list the
  real candidate keys; unknown ids get closest-match suggestions plus a
  concrete valid example).
- **Remote model pickers stay fresh.** Reading the models list triggers the
  same TTL-respecting live-discovery re-check the TUI's picker uses,
  without ever blocking the response on a slow provider.
- **Amazon Bedrock Mantle discovers models live** (same control-plane
  listing as Amazon Bedrock, dated offline fallback), and the provider
  contract now requires every provider to declare its model source, a
  bare hardcoded model array no longer passes.
- **CI fix sessions hand you a real session id.** The id on the approval
  record, the verb result, and the channel notification is the actual
  spawned session (attachable/resumable), previously it was an internal
  scheduling handle that resolved to "Session not found". A failed start
  records the honest failure instead of a dead id.
- **The settings-migration receipt reaches your surface** via the same
  attach-time receipts feed as other daemon notices, exactly once, it no
  longer lives only in the activity log.
- **The auto-update loop takes the HOST artifact's identity.** The daemon
  facade previously compared the SDK package version against release tags
  and swapped `process.execPath`, wrong whenever the daemon is embedded in
  a host binary with its own version and release line. `DaemonConfig` (and
  `bootDaemon`) now accept `updateArtifact: { version, execPath? }`; the
  SDK's own daemon CLI passes its release version (behavior unchanged for
  the SDK-shipped artifact), while the embedded default, no artifact
  identity, means the host manages updates and no loop starts. An
  embedder's version is never compared against SDK release tags.

- **Priced values carry their provenance.** Every gateway verb that serves
  dollars now also says where the rates came from and how fresh they are, so
  a surface renders "your price" vs "catalog price, as of <date>" without
  deriving it client-side:
  - `cost.attribution.get`: rows and the aggregate gain `costSource`
    (`user` | `provider` | `catalog` | `mixed` | null) and `pricingAsOf`
    (oldest ISO date among the dated pricing snapshots that contributed;
    null when undated/unpriced).
  - `providers.usage.get` / `providers.get` / `providers.list`: every model's
    served price now resolves through the one pricing resolver (manual price
    wins, the price shown is the price charged) and carries
    `pricing.source` + `pricing.asOf`; the usage snapshot's `pricingSource`
    widens to `user | catalog | provider | mixed | none` plus `pricingAsOf`.
  - Fleet verbs (`fleet.snapshot` / `fleet.list` / `fleet.archived.list` /
    `fleet.attempts.*`): nodes and attempt usage gain optional `costSource`
    and `pricingAsOf`, stamped at pricing time and folded through aggregates
    (one shared source reports itself, disagreement is `mixed`, the oldest
    date wins). Usage records committed before this change report no
    provenance, honest absence, never back-filled.

- **`/status` receipt consumption is now explicit.** Daemon receipts
  (update/crash/migration notices) were delivered destructively to the FIRST
  authenticated `/status` reader, including identity probes and keepalives
  that parse only status/version, so a receipt could be eaten before any
  rendering surface saw it. Now a plain `GET /status` never returns or
  consumes receipts; a reader that wants them passes `?receipts=consume`
  (typed on the operator client as `control.status` input
  `{ receipts?: "consume" }`) and receives undelivered receipts exactly once.
  Consumers: probes and keepalives stop eating receipts with no change on
  their side; rendering readers must now pass the explicit flag to receive
  receipts.

### Fixed

- **Glob matching for scoped rules is built in a single pass, so `**` keeps
  matching under heavy use.** Path-scope approval rules (an "allow edits under
  this directory" grant), host/network-scope rules, and the credential-read
  defaults converted their glob patterns to regexes by round-tripping the `**`
  wildcard through a placeholder sentinel via repeated global `String.replace`.
  On engines that let a `/g`-flagged regex carry `lastIndex` state into a later
  `replace`, the sentinel-restore step could be skipped after many calls,
  leaving the placeholder in the pattern so a `**` rule silently stopped
  matching, a directory-scoped approval would then re-ask for a sibling file
  it had already covered. The conversion now runs as a single forward character
  scan that holds no state and cannot mis-fire, and the shared matcher's `**/`
  prefix expansion is fixed as well.
- **The HTTP approval route forwards the full decision, not just
  note/remember.** `POST /api/approvals/{id}/approve|deny` now carries
  `rememberTier` (tier grants mint durable rules and sweep queued asks they
  cover), the deny `reason` (rides the structured declined result so the
  model adapts), and `modifiedArgs` (an argument-modifying approval, e.g.
  the typed answer to a command's terminal prompt, reaches the waiting
  call; `selectedHunks`, when present, supersedes it). Previously these
  worked in-process only: over HTTP, tier grants minted nothing, deny
  reasons vanished beyond the audit note, and an exec-prompt answer never
  reached the waiting command. Responses now include a `recorded` block
  derived from the broker's returned record (never echoed from the request)
  reporting what was actually recorded; malformed decision fields are
  honest 400s. Surfaces already sending the forward-compatible body take
  effect with no change on their side.

- Absent-from-catalog models no longer look free: the models.dev transform
  kept a missing cost as null instead of coercing to $0 (catalog cache
  bumped to v2 so stale zero-coerced caches refetch).
- Two store snapshots requested within the same millisecond no longer
  overwrite each other (filenames uniquify).
- Daily store-snapshot dedup runs on the scheduler's own clock: each
  snapshot's file time is stamped with its logical creation time (a
  production no-op), so the once-per-day check and the listed creation
  times agree under an injected clock instead of misfiring against the
  wall clock.

## [1.7.1] - 2026-07-11

**1.7.0 broke local-provider discovery in production. Consumers on 1.7.0 should
upgrade straight to 1.7.1, do not stay on 1.7.0.**

### Fixed

- **`GATE_SUITES` (the eval harness's standing-gate suite set, added in 1.7.0)
  was unreachable through any public import path.** `evaluateGate`'s new
  absolute per-dimension floor enforcement and `GATE_SUITES`, documented
  in-source as "the separate, all-floors-passing set the standing gate
  runs" and the intended migration off `BUILTIN_SUITES`, were exported only
  from the internal `platform/runtime/eval/index.ts` barrel. The public
  `platform/runtime/observability` subpath re-exported `BUILTIN_SUITES` but
  never `GATE_SUITES`, and there was no dedicated `platform/runtime/eval`
  subpath, so consumers had no way to import it. `GATE_SUITES` is now
  re-exported alongside `BUILTIN_SUITES` from `platform/runtime/observability`
  (the existing, idiomatic barrel, no new subpath needed). The registry
  install-smoke check now resolves `GATE_SUITES` through the public
  specifier as part of every release.
- **Local/discovered LLM providers (Ollama, LM Studio, llama.cpp, vLLM, TGI,
  LocalAI) threw at discovery, breaking every local-server user on 1.7.0.**
  The `openai` npm dependency's client constructor started throwing
  `"Missing credentials..."` on a falsy `apiKey` (previously it only threw on
  `undefined`) somewhere between 6.29 and 6.46. `platform/providers/discovered-factory.ts`
  registers every discovered local server with a hardcoded `apiKey: ''`
  (local servers don't need a real key), and that empty string reached
  `new OpenAI({ apiKey })` unchanged in `openai-compat.ts`, `openai.ts`, and
  `lm-studio-helpers.ts`, so `ProviderRegistry.registerDiscoveredProviders()`
  crashed at startup for anyone running a local model server. Fixed by
  substituting a harmless placeholder (`'gv-local'`, the same literal the
  builtin-provider registry's own anonymous-provider fallback already used)
  whenever the effective `apiKey` is empty, at the point each of those three
  files constructs an `openai` client. `configured`/`isConfigured()` status is
  still derived from the ORIGINAL `apiKey` value, so unconfigured/anonymous
  state is unaffected.
- **The SDK's own `openai` dependency range (`^6.29.0`) let the published
  package resolve to a version its own test suite never ran against.**
  `bun.lock` pinned `openai@6.35.0`, so `bun install --frozen-lockfile` in CI
  always tested a safe, older resolution, but a fresh consumer install
  (`npm install` / `bun add` with no matching lockfile) followed the semver
  range to whatever was newest (6.46.0), which carried the breaking
  constructor change above. The lockfile shielded CI from exactly what fresh
  installs got. `openai` is now exact-pinned to `6.46.0` in
  `packages/sdk/package.json` (matching this same dependency block's existing
  exact pins on `cloudflare`, `google-auth-library`, and `pdfjs-dist`), and
  the regression tests below run against whatever version is actually
  resolved so a future drift back to a range would surface as a real failure
  rather than a silent gap between the lockfile and a fresh install.

## [1.7.0] - 2026-07-11

### Added

- **Real WebAuthn step-up verification for mutating relay calls (server side).**
  The relay step-up policy previously shipped only a hook and a fail-closed
  injected verifier, every mutating call over the relay was refused. It now
  ships a working ceremony over node/Web Crypto with no external WebAuthn
  library. Two admin/authenticated operator verbs drive it:
  `stepup.credentials.register` (admin/local-only) stores a passkey, its
  `credentialId`, COSE public key, and starting signature counter, in the
  daemon secret store and records the deployment policy (rpId, allowed origins,
  user-verification requirement), accepting `'none'` attestation (the standard
  self-hosted posture, documented in `docs/relay-zero-knowledge.md`); and
  `stepup.challenge.mint` issues a short-lived, single-use challenge bound to the
  calling session/rendezvous (freshness window `ttlMs`, clamped 5s–300s, default
  120s). The daemon's real `StepUpAssertionVerifier` verifies a P-256 ECDSA
  assertion over `authenticatorData || SHA-256(clientDataJSON)` with full
  `clientDataJSON` type/challenge/origin checks, an rpIdHash check, the
  user-presence flag (and user-verification when required), and
  signature-counter regression detection; only a complete pass consumes the
  challenge and advances the stored counter, and everything else still fails
  closed with an honest reason. The challenge-mint path is exempt from the gate
  (it is the bootstrap for producing an assertion); credential registration is
  not. New: `stepup.credentials.register` + `stepup.challenge.mint` operator
  verbs, and the daemon-side `StepUpService`/`verifyStepUpAssertion` core wired
  as the relay gate's verifier.
- **Live event streaming over the relay tunnel.** The relay tunnel carried only
  unary request/response; live event subscriptions (SSE) fell back to polling for
  relay-connected surfaces. The hop/tunnel protocol now has a streaming frame
  family over the established E2E channel, `stream-open` / `stream-data` /
  `stream-overflow` / `stream-close`, all sealed as ciphertext to the relay
  exactly like every other payload. The daemon bridges its existing realtime
  event source into `stream-data` frames with a **bounded** per-stream send
  buffer and a per-pipe stream cap (consistent with the relay server's limits);
  on overflow it drops-with-notice via a `stream-overflow` frame carrying the
  dropped count (never a silent gap), and close is clean in both directions. On
  the client, the relay-backed `fetch` opens a `text/event-stream` request as a
  tunneled stream and returns a streaming `Response`, so the existing
  Server-Sent-Events connector idiom (`openServerSentEventStream`) works over the
  relay unchanged, a surface that rejects SSE over relay today can lift that
  rejection and call it directly. New tunnel frame types
  (`TunnelStreamOpenHeader`, `TunnelStreamDataHeader`, `TunnelStreamOverflowHeader`,
  `TunnelStreamCloseHeader`).

- **Sandbox boundary escalations now ride the ONE approval broker, plus an
  optional model-judgment tier for the residual ask-tail.** (a) When the
  per-command exec sandbox is active and a command needs host access a
  boundary-safe command would not (network, host-privilege escalation), that
  escalation is now brokered through the SAME approval broker as a permission ask
  and an MCP elicitation, attributed to the sandbox and the specific escalation
  (`{ kind: 'sandbox-escalation', sandbox, escalations }`), so every surface's
  approval UI renders it and background bubbling applies. A refused escalation
  denies the command before it spawns; the frozen catastrophic block is enforced
  independently and untouched. (b) A new dark, graduation-tracked
  `sandbox-model-judgment` flag gates an optional model-judgment pass on the
  residual ask: a provider call over the command, its sandbox plan, workspace
  context, and the policy reasons produces a PROPOSED verdict with stated
  reasons. Per recorded doctrine, "permission settings are the sole authority
  for command-class risk; the exec-layer unconditional block is a frozen
  catastrophic-only list … that must NEVER expand without Mike's explicit
  approval", the tier NEVER converts allow→deny and NEVER touches the frozen
  list; its verdict either annotates the human ask ("model judgment: looks safe
  because… / flags risk because…", the default) or, only when the operator opts
  into `sandbox.judgmentAutoApprove`, auto-approves a looks-safe verdict. A
  flags-risk verdict never auto-denies, and a judgment failure degrades to a
  plain ask. Every judgment leaves a receipt. New:
  `createSandboxEscalationApprovalHandler`, `runSandboxJudgment`,
  `applySandboxJudgment`, `createSandboxJudgmentProvider`,
  `buildSandboxEscalationHandler`, and the `sandbox-escalation` attribution
  member.
- **A decision-log → OTLP exporter: the permission/policy decision log maps to
  OpenTelemetry span and log semantics.** The decision log already records every
  allow/deny with its evaluation layer and reason; this exposes that
  ahead-of-field data by mapping each record to OTLP, `decision.id`, `tool.name`,
  `command.class`, `permission.mode`, `decision.layer`, `decision.reason`, and
  `decision.allowed` as attributes, and POSTing it as OTLP/HTTP JSON (which the
  protocol supports) with the platform's `instrumentedFetch`, so there is no new
  heavyweight dependency. Honest scope: EXPORT-ONLY, no ingestion. Off by default
  behind three new config keys, `telemetry.decisionOtlpEnabled`,
  `telemetry.decisionOtlpEndpoint`, `telemetry.decisionOtlpSignal`
  (`span` | `log` | `both`), spans POST to `<endpoint>/v1/traces` and logs to
  `<endpoint>/v1/logs`. Export never throws: an unreachable collector never
  blocks a permission decision. New: `exportDecisions`, `buildTracePayload`,
  `buildLogsPayload`, `decisionToSpan`, `decisionToLogRecord`,
  `decisionAttributes`, and the OTLP shape types.
- **A fresh-context DISTILLER compaction strategy, as an alternative to in-place
  structured summarization.** Instead of assembling a handoff from many targeted
  extraction calls over the message history, the distiller makes ONE fresh model
  call that distills the conversation into a structured continuation brief (task
  state, decisions made, open threads, key file/symbol references) which seeds a
  fresh context. Selection is the new `behavior.compactionStrategy` config key
  (`structured` default | `distiller`), and the distiller graduates through the
  new dark, graduation-tracked `compaction-distiller-strategy` feature flag, when the flag is off, a `distiller` config value honestly resolves back to
  `structured`. Every distillation is scored through the SAME quality scorer as
  the structured strategy: a distillation below the quality floor (or a fresh
  call that is unavailable) FALLS BACK to the structured strategy, and the
  compaction receipt names the strategy that ran plus the requested strategy and
  the fallback reason. Standing instruction-chain / active-skill re-injection at
  the compaction boundary applies to both strategies (the distiller re-injects
  through the same `buildReinjectedInstructions` seam, parity, not a second
  copy). New: `distillConversation`, `resolveCompactionStrategy`,
  `CompactionStrategyChoice`, and the `requestedStrategy` /
  `strategyFallbackReason` receipt fields.

- **A steer message to a wedged agent now re-triggers its processing loop
  instead of being silently dropped.** `AgentManager.wakeWithSteer(agentId,
  steer)` re-triggers a terminally-FAILED agent, one whose turn loop has
  definitively exited (an exhausted turn / circuit-breaker loop, idle-after-
  error, or a watchdog kill), by restoring honest prior context (a summary of
  the frozen transcript tail, not a risky tool-call replay) and injecting the
  steer as a fresh user turn. Only that safe subset is woken: re-running a
  still-live loop would race its promise, so a genuinely-running agent still
  receives its steer through the message bus and drains it at the next turn
  boundary exactly as today, and a completed/cancelled agent is not auto-woken.
  The fleet steer path (`ProcessRegistry.steer`) routes a failed agent's steer
  through the wake instead of the previous honest-but-dead-end refusal; a
  still-running ('stalled') agent is not re-run (no false success).
- **A model-invokable `context_accounting` tool: the model can read its own
  context composition honestly.** Registered on the standard tool roster (every
  consumer inherits it like `repo_map`), it reports, from existing records,
  never estimated-as-fact, what was passively injected this turn (memory record
  ids, sources, and why), the recall-contract outcomes (relevance floor, records
  dropped to fit the budget, lexical-fallback degraded mode, index-unavailable
  reasons), compaction state, and token-budget state. Provider-measured token
  counts are reported as fact; heuristic values (per-turn injection token cost,
  context-used percent) are flagged as estimates. This lets the model tell "no
  memory exists" apart from "recall was floored" apart from "the index is
  unavailable." The tool binds to a session via a settable
  `ContextAccountingHolder` (exposed as `runtimeServices.contextAccountingHolder`)
  that an interactive consumer populates with its Orchestrator-backed source;
  unbound, the tool says so honestly rather than inventing an accounting.
- **A child agent that dies abnormally now delivers a structured failure
  envelope to its supervising parent instead of a bare status.** When a spawned
  agent terminates on an API error, watchdog kill, budget exhaustion, an
  exhausted turn / circuit-breaker loop, or a cancel/kill, the parent's poll
  (`agent` tool `status` / `get` / `wait`) returns a `failure` envelope
  `{ agentId, phase, reason: { code, message }, partialOutputs }`. The reason
  code is classified from the child's own record (`max_turns`,
  `circuit_breaker`, `watchdog_timeout`, `budget_exhausted`, `claim_unverified`,
  `api_error`, `killed`, `interrupted`, `error`); `partialOutputs` is whatever
  the child genuinely produced, its last committed output and a role-tagged
  transcript-tail summary from the live-or-frozen conversation snapshot, never
  fabricated, with an honest note when it produced nothing. A failed WRFC
  owner's echoed failure message is not passed off as genuine output.
- **Per-model edit-failure and declared-exec-expectation-miss telemetry, so
  tool-format regressions surface as data.** A new process-wide recorder
  (`ToolFormatTelemetry`, mirroring `platformMeter`) counts, keyed by model id
  and failure class, the edit tool's no-match / multi-match / external-conflict
  / generic failures and its whitespace/fuzzy lenient fallbacks, plus each
  declared exec expectation miss (`exit_code` / `stdout_contains` /
  `stderr_contains`). It is fed at the two tool-execution loops (main session
  and background agents), which know the active model, and read through the
  existing runtime metrics snapshot at `GET /api/runtime/metrics` under a
  `toolFormat` key (`{ byModel: { [model]: { [class]: n } }, byClass }`). This
  is measurement only: nothing is read back to switch behavior, and it is
  explicitly NOT a per-model edit-format matrix. An ordinary non-zero exec exit
  (no declared expectation) is not counted, only genuine format regressions.
- **MCP server elicitation requests now reach the model and the human through
  the one approval broker.** An MCP server's `elicitation/create` request (the
  spec's ask-the-user channel) was previously hard-rejected by the client with
  a JSON-RPC `-32601` before anyone was consulted. It is now translated into a
  `PermissionPromptRequest`, attributed to the asking server
  (`attribution: { kind: 'mcp-server', serverName }`), category `delegate`, and routed through the same `ApprovalBroker.requestApproval` as a permission
  ask, so every surface's existing approval UI renders it and background-agent
  bubbling applies. Approve maps to the elicitation `accept` action (carrying
  any surface-supplied content, never fabricated); deny/expire maps to
  `decline`. The client advertises the `elicitation` capability at handshake
  only when the resolver is wired, and still returns `-32601` for genuinely
  unsupported server methods (`roots/list`, `sampling/createMessage`).
- **An agent-side ACP adapter: GoodVibes is now drivable from ACP-capable
  editors (Zed and others) over stdio.** `serveAcpAgent` /
  `GoodVibesAcpAgent` (exported from `@goodvibes/engine/platform/platform/acp`, run
  via `bun scripts/acp-agent.ts`) implement the Agent Client Protocol's agent
  interface on top of the new embedding API: `session/new` boots an embedded
  GoodVibes session against the editor's cwd, `session/prompt` submits text and
  streams runtime turn/tool events back as `agent_message_chunk` /
  `tool_call` / `tool_call_update` notifications, permission asks bridge to
  ACP `session/request_permission` (allow once / allow always / reject), and
  terminal turn events map to honest stop reasons (`end_turn`, `cancelled`,
  `max_tokens` for context overflow, `max_turn_requests` for the tool-loop
  circuit breaker, `refusal` otherwise). Unsupported protocol features are
  reported honestly as `capability: false`, `loadSession`, image/audio/
  embedded-context prompts, and client-supplied MCP servers, never stubbed;
  cancellation is best-effort (queued input cancelled via the broker, prompt
  resolves `cancelled`; an in-flight provider call is not aborted).
- **The operator contract published as a real OpenAPI 3.1 document, generated
  with a drift gate.** `bun run openapi:generate` derives
  `operator-openapi.json` from the committed operator contract: all 378
  cataloged methods appear, REST-bound methods as path operations with their
  real JSON Schemas embedded (OpenAPI 3.1 takes full JSON Schema unmodified),
  invoke-only methods listed on the generic invoke endpoint, plus the
  contract's bearer/session-cookie auth schemes. The 97 methods lacking typed
  SDK client IO are marked honestly (`x-typed-client-io: false`, counted in
  `x-untyped-client-io-count`, mirrored in the `x-operator-methods` index),
  never omitted; schema-less request/response bodies say so
  (`x-schema-coverage: schema-less`) instead of receiving invented schemas.
  Fetchable as `@goodvibes/engine/contracts/operator-openapi.json` /
  `@goodvibes/engine/platform/contracts/operator-openapi.json` and committed at
  `docs/operator-openapi.json` (byte-identical copies from one generator).
  Drift in either copy reddens `contracts:check`, the generated-artifact idiom.
- **SDK Embedding API 1.0, a documented, stability-marked entry point
  (`@goodvibes/engine/platform/embed`) for embedding a GoodVibes session in another
  application.** `createEmbeddedSession({ workspace, homeDirectory,
  requestPermission })` boots an in-process daemon for the workspace and returns
  an `EmbeddedSession` exposing the minimal stable contract: the runtime event
  bus to receive typed events, a `submit()` seam to send input, the approval
  broker with an injected permission callback bridged onto it, and an idempotent
  `stop()`. The surface is a curation of existing runtime machinery, it invents
  no new engine, and is FROZEN at 1.0, pinned by a dedicated api-extractor
  report (`etc/goodvibes-platform-embed.api.md`) wired into `api:check` so an
  accidental breaking change to the embed surface fails the gate. The daemon
  facade now exposes its runtime bus and session broker (`eventBus` / `sessions`)
  so an in-process embedder can subscribe and submit without going over the wire.
- **A capability-bundle plugin format with SHA-256-pinned distribution and a
  governed marketplace index.** A bundle manifest declares exactly which
  capabilities a plugin needs, the security capabilities it uses plus the tools
  it registers, hooks it subscribes to, config domains it reads, and channels it
  touches, and the runtime grants it ONLY what it declared. A deny-by-default
  guard (`createBundleCapabilityGuard` / `enforceBundleCapability`) refuses any
  tool, hook, config domain, channel, or security capability the manifest did not
  list; over-reach into high-risk capabilities beyond the bundle's trust tier is
  withheld and recorded (quarantined on install via `planBundleActivation`)
  rather than silently granted. Distribution is SHA-256 pinned:
  `fetchAndVerifyBundle` resolves a file/URL/git source and verifies the expected
  hash BEFORE returning, a missing or mismatched pin is a hard `BundlePinRefusal`
  with no install-anyway path. The `PinnedMarketplaceIndex` format is governed by
  construction: each entry's pin and capability summary are required by the type,
  so a self-hostable registry built from it cannot represent an unpinned or
  capability-opaque bundle. Shipped under
  `@goodvibes/engine/platform/platform/runtime/ecosystem` with a `plugin-bundle`
  init/validate CLI (`scripts/plugin-bundle.ts`).
- **A zero-knowledge, self-hostable relay so a daemon is reachable from outside
  the LAN without the relay operator being able to read the traffic.** A daemon
  connects OUTBOUND to the relay and registers under an unguessable rendezvous
  id; a surface dials the same id; the relay pairs the two multiplexed pipes and
  forwards OPAQUE bytes. Zero-knowledge is structural: an NK-style end-to-end
  handshake (ECDH P-256 → HKDF-SHA-256 → AES-256-GCM, all Web Crypto, no new
  dependency and nothing hand-rolled) runs INSIDE each pipe before any
  application byte, so the relay only ever sees ciphertext plus connection
  metadata. Daemon authentication is by static-key pinning from the pairing
  payload, a curious or malicious relay that lacks the daemon's static private
  key cannot derive the session keys and its forged handshake confirmation is
  rejected. Ships the runtime-neutral protocol + crypto as
  `@goodvibes/engine/transport-core/relay` (handshake, `RelaySecureChannel`,
  daemon identity (de)serialization, and the QR-encodable pairing-payload codec)
  and the rendezvous server as `@goodvibes/engine/daemon-api` `RelayHub` /
  `createBunRelayServer`, deployable standalone on a VPS via the
  `goodvibes-relay` bin. No accounts; per-instance caps (max daemons, pipes,
  per-daemon pipes, message size) and per-address handshake rate limiting keep a
  public instance from becoming a liability; a client dialing an unregistered id
  gets an honest `daemon-offline` error.
- **Daemon + client integration for the relay path, the existing typed client
  works unchanged over the relay.** Because the operator protocol is
  contract-driven REST-over-JSON, the relay tunnels whole HTTP request/response
  pairs inside the E2E channel: the client half is a relay-backed `fetch`
  (`createRelayClient` in `@goodvibes/engine/transport-realtime`) you hand to the
  SDK as `fetchImpl`, so `sdk.approvals.list()` and every other typed call just
  works, the operator's auth token rides inside the tunnel, invisible to the
  relay. The daemon half (`createRelayDaemonRegistration` in
  `@goodvibes/engine/daemon-api`) dials the relay OUTBOUND with reconnect/backoff,
  terminates the E2E channel INSIDE the daemon, and replays tunneled requests
  through the daemon's own route dispatcher (tagged with an `x-goodvibes-via-relay`
  header). New `relay.*` daemon config (`relay.enabled` default OFF, `relay.url`,
  `relay.rendezvousId`, `relay.label`) and a graduating `relay-connect` feature
  flag (default OFF) triple-gate it; the daemon facade starts an outbound
  registration at boot only when config + flag + url all agree. The daemon mints
  a QR-encodable pairing payload (rendezvous id + pinned public key + relay url)
  a surface scans to connect. No new operator methods were added, reachability
  reuses the existing REST surface, so the contract ratchet holds at 97 with REST
  parity and Stage-B fixtures unchanged.
- **Security posture around the relay path.** (a) A WebAuthn step-up policy hook:
  when `relay.requireStepUpForMutations` is on, mutating operator calls arriving
  via relay must carry a recent WebAuthn assertion (which methods are mutating
  comes from the existing catalog read/write split). The SDK ships the policy and
  verb metadata; actual assertion verification is a consumer-side ceremony wired
  as an injected `StepUpAssertionVerifier`, and the policy FAILS CLOSED until one
  is, it never fakes a pass. (b) `mintLanCertificate` mints a local CA + SAN leaf
  certificate (via openssl, not hand-rolled ASN.1) for the daemon's LAN endpoints
  so browsers stop warning on LAN access; it generates + stores + returns paths
  that plug into `controlPlane.tls`, while trusting the CA on the OS is documented
  as the user's step. (c) Relay connections are visibly distinct: every tunneled
  request carries `x-goodvibes-via-relay` (`isRelayTunneledRequest`) and the
  daemon exposes the relay registration status, so surfaces can show "via relay".
  A new docs page (`docs/relay-zero-knowledge.md`) states the threat model
  plainly, what the relay can and cannot see, and what a malicious relay could
  do (connection metadata, traffic analysis, DoS).
- **A shared registered-workspace registry the whole platform reads.** A
  daemon-side store of the project roots an operator has explicitly opted into,
  the platform-wide successor to the agent fork's local
  `registered-workspaces.json` (the persisted record shape is kept identical so
  that file migrates in). Settled coverage semantics: coverage flows DOWN a
  registered root's subtree and never up; a nearer registered root wins when
  registrations nest; a "no" to a prompt is remembered subtree-scoped at the
  root that was asked; and worktree inheritance follows the git
  worktree→main-repo LINK (resolved from `git rev-parse --git-common-dir`), not
  path ancestry, so an orchestration-spawned sibling worktree living outside the
  registered root still inherits its main repo's registration. Registering an
  absurdly broad root (`$HOME`, `/`, or the daemon state dir) is refused through
  the same root-guard the checkpoint manager uses. Ships as
  `@goodvibes/engine/platform/platform/workspace` exports (`WorkspaceRegistrationStore`
  with user-scoped, injectable I/O; the pure `resolveWorkspaceRegistration`; the
  `probeWorktreeLink` link probe) plus four operator verbs with typed IO and REST
  parity: `workspaces.registrations.list` / `.add` / `.remove` and
  `workspaces.resolve`. The checkpoint manager's registered-workspace consumers
  adopt it in their own rounds.
- **The eval harness is now a standing CI gate.** `bun run eval:gate` runs the
  all-floors-passing `standing-gate` suite through the production eval paths
  (EvalRunner → scoreScenario → the gate), compares each suite against the
  checked-in baseline (`eval/baseline.json`), prints every scenario's PASS/FAIL
  and score, and exits non-zero on ANY absolute-floor failure OR regression, no
  silent green. It is wired into CI as a required `eval-gate` job (never
  `continue-on-error`), which drift-checks the baseline first
  (`bun run eval:baseline:check`) so a stale baseline fails loudly. Baselines
  regenerate ONLY through the explicit `bun run eval:baseline`. A separate
  `standing-gate` suite backs the gate because the branch-exercising
  `BUILTIN_SUITES` deliberately include floor-failing fixtures and can never be
  honestly green. Also adds a Terminal-Bench-style external task-suite adapter
  (`runTaskSuite` and friends, exported from the eval module): it discovers a
  directory of tasks (each a `task.json` + verification script), runs each
  through an injected real-session executor, runs its verifier, and reports
  pass/fail per task, the adapter contract plus a small bundled example suite,
  not a benchmark import.
- **The sandbox policy surface is now reachable from public subpaths.**
  `decideSandboxedExec`, `detectSandboxAvailability`, and `probeSandboxHost`
  existed but were not exported from any public subpath, so a consumer could not
  wire its approval flow to the sandbox policy. They ship now through
  `@goodvibes/engine/platform/platform/runtime/permissions/sandbox-policy`
  (`decideSandboxedExec` + its decision/input types) and
  `@goodvibes/engine/platform/platform/tools/exec/sandbox` (the runner:
  `detectSandboxAvailability`, `probeSandboxHost`, `buildBwrapArgv`, the
  plan-resolution helpers, and their types), the exact paths the exec-sandbox
  entry below names, now real, each with its own bundle budget.
- **A per-command exec sandbox (bubblewrap) to shrink the approval tail.** When
  bubblewrap (`bwrap`) is available on a Linux host, exec tool calls can run
  inside a per-command OS boundary, the workspace bound read-write, the rest of
  the filesystem read-only, `/tmp` isolated, `$HOME` optionally masked, and
  network disabled by default, composed with (not replacing) the existing
  credential-env scrub. Availability is detected honestly: no bwrap, or any
  non-Linux host, reports unavailable with a stated reason and the exec path is
  byte-for-byte unchanged; macOS is unavailable this release (no faked parity).
  New `@goodvibes/engine/platform/platform/tools/exec/sandbox` provides the pure,
  injectable runner (host probe → availability, bwrap-argv construction,
  per-command plan) and `runtime/permissions/sandbox-policy` the sandbox-aware
  permission input: a command that runs entirely inside the boundary with no
  host-access need can auto-allow where prompt mode would ask, while commands
  that need real host access surface as explicit escalation asks NAMING what
  they want, "wants network", "wants host privilege escalation", "wants network
  (package install)". Network is off by default with a per-command/per-workspace
  egress allowlist that re-enables it as a named escalation; when bwrap cannot
  guarantee network isolation on the host, the decision metadata says so
  (`network: 'unknown'`) rather than claiming containment. Every sandboxed run's
  result records `sandboxed`, `sandbox_boundary`, `sandbox_network`, and
  `sandbox_escalations`. Config lands under `sandbox.*`: `sandbox.enabled`
  (default OFF, gated by the new graduation-tracked `exec-sandbox` feature flag,
  currently `dark`), `sandbox.egressAllowlist`, and `sandbox.workspaceWritable`.
  The frozen catastrophic command block (rm -rf /, dd to a device, mkfs, fork
  bomb …) stays an unconditional exec-time denial, in force identically inside
  the boundary, the sandbox policy only ever relaxes an ask to an allow, never
  a deny to an allow, and never inspects or expands that block.

- **A unified message-anchored rewind service that joins the platform's three
  history systems.** New `@goodvibes/engine/platform/platform/rewind` is one
  coordinator, never a fourth history store, over the workspace checkpoint
  manager (git-backed, sessionId-stamped), the conversation store, and file
  undo. Given a session turn anchor it can restore files (the nearest workspace
  checkpoint), the conversation (truncate session state to the anchor), or both,
  through injectable ports over those existing stores; a part with no store
  wired on the runtime is honestly reported unavailable rather than faked. Two
  ws-only operator verbs land with typed IO and register together with their
  descriptors: `rewind.plan` is a read-only dry-run preview of exactly what
  would change plus a single-use confirm token, and `rewind.apply` is
  confirm-gated (the checkpoints.restore idiom, an unconfirmed call returns a
  non-error refusal naming `rewind.plan`, a bad token is a 400, `confirm:true`
  bypasses). Every apply records an undo point so the rewind is itself
  reversible: the workspace restore reuses the pre-restore safety checkpoint it
  already takes, and the conversation store its captured pre-rewind snapshot,
  both surfaced in the receipt's `undo` block. Applies emit a `REWIND_APPLIED`
  receipt event (and plans a `REWIND_PLANNED`) on the workspace domain so
  surfaces can render them. The service and verbs land this round; consumer
  `/rewind`, `/undo`, and `/redo` commands build on them later.

- **Feature-flag graduation as a release policy.** The platform ships most
  feature flags default-off and flips them on only once validated, but nothing
  forced a per-release decision about the flags that had earned their way on.
  New `@goodvibes/engine/platform/platform/runtime/feature-flags` graduation
  bookkeeping gives every flag an owner-facing graduation state, `dark`
  (default-off, no evidence), `soaking` (accumulating evidence),
  `graduate-candidate` (judged ready, awaiting a decision), `graduated`
  (default flipped on), or `blocked` (held off with a dated reason), plus a
  validation-evidence bundle wired from the machinery that already exists (the
  permissions divergence simulator); a flag with no instrumentation honestly
  reports "no evidence collected" and is never given a fabricated readiness. A
  new read-only operator verb `flags.graduation.report` (ws-only, typed IO,
  registered with its handler) returns the report, and a release-time script
  `bun run flags:graduation`, wired into `release:verify`, FAILS the release
  when any flag sits in `graduate-candidate`, forcing each validated flag to
  flip on or record a dated blocker every release. It is bookkeeping that
  forces a decision, not a new simulation system.

- **The Home Assistant conversation turn can ground itself in the pre-registered
  home graph.** The `/api/homeassistant/conversation` route now accepts an
  optional grounding reference, a `knowledgeSpaceId` / `installationId` (nested
  under `grounding`, or top-level, snake_case accepted). When present, the turn
  consults the pre-registered home-graph knowledge space (`HomeGraphService.ask`)
  for the user's actual question and folds the retrieved grounding, the graph's
  own answer text plus its confidence, into the turn's system prompt, closing
  the index-then-query loop the HA integration already opens by registering and
  refreshing the graph. Best-effort and honest: an absent reference or reader
  leaves the turn ungrounded, an empty answer adds nothing, and a graph failure
  degrades to an ungrounded turn rather than breaking the conversation. The
  grounding block tells the model to still verify live device/entity state
  through Home Assistant tools before acting on prior home knowledge.
- **Session-scoped permission mode and context usage on the operator wire.**
  Three new daemon gateway verbs let a remote surface (webui) read and write a
  session's permission mode and read its context-window pressure, instead of
  only touching the daemon-wide `permissions.mode` config the way it did
  before while the in-process TUI saw per-session state. `sessions.permissionMode.get`
  and `sessions.permissionMode.set` speak an operator vocabulary
  (`plan`/`normal`/`accept-edits`/`auto`, plus a read-only `custom`) mapped onto
  the internal config modes; a set flows to every surface as a
  `runtime.permissions` `PERMISSION_MODE_CHANGED` event via the already-wired
  mode-change binding, and reports the `previousMode` it replaced.
  `sessions.contextUsage.get` returns `estimatedContextTokens` (the token
  estimator's figure, flagged `estimated: true`, never presented as a measured
  provider count), the model `contextWindow`, and the derived `contextUsagePct`
  and `contextRemainingTokens` from the one shared `deriveContextUsage` helper
  the in-process context chip also uses. All three answer only for the live
  local runtime the daemon hosts; any other session id is an honest 404
  (`SESSION_NOT_LOCAL`). Verbs land with typed IO and register together with
  their descriptors, so none is a cataloged-but-unhandled 501.
- **A local-first MCP (Model Context Protocol) server that exposes the operator
  surface.** New `@goodvibes/engine/platform/platform/mcp/server` generates MCP tool
  definitions from the operator catalog (every cataloged, invokable operator
  method becomes one tool, its dotted method id mapped to an MCP-safe name and
  its operator input schema carried over verbatim) rather than hand-writing
  them, so the tools an external agent tool sees can never drift from the
  daemon's contract. The session lifecycle methods, create, attach
  (`sessions.get`), send a message (`sessions.messages.create`), read a
  transcript (`sessions.messages.list`), and steer a live turn, are lifted to
  the front as first-class tools. The server speaks JSON-RPC 2.0 over a
  newline-delimited (stdio) transport with no external MCP dependency, and
  dispatches every `tools/call` through an injected invoker, so the transport
  that reaches the daemon is the consumer's choice. `createOperatorMcpServer({
  contract, invoke })` builds a ready-to-serve server; `buildOperatorMcpTools`
  exposes the generator on its own.
- **The single canonical skill service, hoisted into the SDK.** New
  `@goodvibes/engine/platform/platform/skills` owns one skill model (Markdown with
  YAML-style frontmatter), one progressive-disclosure read path (a cheap index
  line, name + description + metadata, no body, loaded for every skill, the
  full body read only for the one skill invoked), and one CRUD surface over an
  injectable store (a filesystem store of `<name>.md` documents and an in-memory
  store ship in the box), so consumers stop each carrying their own drifting
  copy. Exposed over the operator surface as five new daemon gateway verbs, `skills.list`, `skills.get`, `skills.create`, `skills.update`, `skills.delete`
 , with typed IO, honest absence (`skills.get`/`skills.update` 404 when the
  skill does not exist; `skills.delete` returns `{ deleted: false }` rather than
  pretending a phantom skill was removed), and a name-conflict 409 on create.
  The verbs' handlers register together with their descriptors, so a skills verb
  is never a cataloged-but-unhandled 501.

- **`repo_map` tool, a model-invoked, token-budgeted repository map.** A new
  read-only tool the model CALLS (never passive always-on injection) to orient in
  an unfamiliar codebase: it returns a per-directory source-file count plus the
  highest-centrality source files, ranked by how many other files import them
  (import-graph centrality), with file size as a tie-break, and each key file's
  top-level exported symbols. It takes `{ path?, budgetTokens? }` and caps output
  to the token budget, omitting lower-ranked files once the budget is reached. It
  reuses the SDK's existing `ImportGraph` plus a cheap export regex, no
  tree-sitter, no LLM, no process spawn. Registered with the tool registry and
  classified read-only so it auto-approves in prompt mode. As part of this, the
  `ImportGraph` specifier resolver now maps a `.js`/`.jsx`/`.mjs`/`.cjs` import
  specifier to its TypeScript sibling (`./core.js` → `core.ts`), so import edges
  resolve in TS-ESM projects instead of silently dropping, which also sharpens
  the edit tool's downstream import-graph warning.
- **Post-edit diagnostics in tool results.** After a successful, non-dry-run
  file write or edit, the tool result now carries cheap, in-process diagnostics
  for the touched file so the model sees a broken edit immediately instead of on
  a later build. The first (and only bundled) provider is tree-sitter-backed
  SYNTAX diagnostics for TypeScript/JavaScript, in-process, no process spawn, no
  type checking, and it only runs when a TS/JS project context (tsconfig.json /
  jsconfig.json) is detectable; otherwise it appends nothing (honest absence, not
  a fabricated "no errors"). The write tool attaches a structured `diagnostics`
  array to its JSON output; the edit tool appends a compact text block (its output
  already carries text suffixes). A `DiagnosticsProvider` interface is the seam a
  host can later implement with a full type-checking provider. Config key
  `diagnostics.postEdit` (`'on'` default | `'off'`), default on because the
  bundled provider is cheap and never spawns a process.
- **Background agents respect the session permission mode.** A background /
  subagent's tool calls now run through the same permission layer as the
  foreground turn loop instead of executing ungated. Each call the agent runner
  makes is brokered through the configured session mode (`permissions.mode`):
  `allow-all` changes nothing (zero new friction for autonomous runs);
  `prompt`/`custom` ask via the same approval broker the foreground uses, so a
  background ask surfaces through the existing blocked-on-user machinery, now
  carrying the subagent's attribution (agent id + template) on the
  `PermissionPromptRequest`; `plan` and `accept-edits` apply their matrices; and a
  refusal returns the structured `ToolDenial` on the failed `ToolResult` so the
  subagent continues and reports honestly. A new escape-hatch config key
  `permissions.backgroundAgents` (`'inherit'` default | `'allow-all'`) lets a user
  deliberately exempt background agents from the gate.
- **Fleet lifecycle events + attention state (poll-free fleet).** The live
  process registry now surfaces changes as events instead of poll-only snapshots.
  (1) A new `fleet` runtime-event domain carries per-node lifecycle deltas, `FLEET_NODE_STARTED`, `FLEET_NODE_STATE_CHANGED`, `FLEET_NODE_FINISHED`,
  `FLEET_NODE_BLOCKED_ON_USER`, `FLEET_NODE_UNBLOCKED`, emitted by a bridge that
  diffs the registry's coalesced snapshots (seeds silently on first snapshot; never
  infers finish from absence). The control-plane gateway already fans this domain
  out to subscribed SSE/WebSocket clients, so surfaces can stop polling
  `fleet.snapshot` with no gateway change. (2) A `ProcessNode` blocked on a human
  (a pending shared approval) now carries a derived `needsAttention` marker with
  its reason, a pure projection of state, recomputed each tick, never a second
  store. (3) A new `needs-input` push category (typed `PushNotificationData`
  payload) fires when a node blocks on the operator, carrying a session/node deep
  link, and is suppressed when an operator surface is already attached to that
  session (presence). Emit-side only; consumer surfaces adopt the stream separately.
- **Structured tool-call denials.** A tool call refused by the permission layer
  now returns a structured, call-scoped `ToolDenial` (`{ denied, reason, scope }`)
  on the failed `ToolResult`, plus a self-explaining error string naming the reason
  code and decision scope, never a hung promise or a bare "Permission denied"
  line. Both the phased executor's permission phase and the main orchestrator
  tool-runtime path populate it, so an asking agent (including a background
  subagent) can continue and report honestly instead of guessing.
- **Server-side confirmation for `checkpoints.restore`.** The daemon now refuses
  an unconfirmed restore instead of executing it immediately. A caller supplies
  either `confirm: true` (explicit acknowledgment) or a `confirmToken` from the
  new `checkpoints.restorePreview` verb. `restorePreview` is read-only: it
  returns a preview of what a restore would change (checkpoint label, affected-
  path count + sample, diffstat) plus a short-lived (~2 min), single-use token
  that authorizes the matching restore. An unconfirmed `checkpoints.restore`
  returns a structured, non-destructive refusal body (`result: null,
  refused: true, refusal: {...}` naming both options), a 200, not an error.
  MIGRATION: existing callers that already gate restore behind their own UI
  confirm add exactly one field, `confirm: true`, to their restore invocation;
  no preview round-trip is required. `checkpoints.restore`'s output gained
  `refused`/`refusal` and its `result` is now nullable.

### Changed

- **`GET /api/runtime/metrics` is consolidated onto the `runtime.metrics.get`
  gateway verb; the daemon-api raw REST handler is removed.** The URL previously
  had two servers: the `@goodvibes/engine/daemon-api` raw handler
  (`getRuntimeMetrics` in the operator dispatcher, admin-wrapped) and the
  `runtime.metrics.get` gateway method. They are now one. `runtime.metrics.get`
  gains a `GATEWAY_REST_ROUTES` parity entry (`GET /api/runtime/metrics`), which
  `dispatchDaemonApiRoutes` serves ahead of the operator dispatcher, so the URL
  keeps answering, now through the same in-process handler and the same
  `read:telemetry` scope gate as the methodId-invoke endpoint. **Breaking for
  daemon-api embedders:** the `getRuntimeMetrics` member is removed from
  `DaemonRuntimeRouteHandlers`/`DaemonOperatorRuntimeRouteHandlers`, the
  `DaemonRuntimeMetricsRouteHandlers` interface is deleted, and
  `DaemonRuntimeRouteContext.snapshotMetrics` is dropped. A daemon composed from
  the SDK's own router is unaffected (the gateway verb was already registered);
  an embedder that implemented the raw handler directly should register the
  gateway verb and rely on the REST-parity route instead.

- **Typed-IO coverage ratchet.** A new `contracts:check` gate
  (`scripts/check-foundation-io-coverage.ts`) freezes the number of operator
  methods that lack typed `OperatorMethodInputMap`/`OperatorMethodOutputMap`
  entries (currently 97 of 334) at a checked-in baseline and fails if it grows,
  printing the missing method ids. New methods must ship with typed IO. This is
  a growth freeze, not a burndown of the existing 97.

### Fixed

- **A memory update patch can now change only the temporal validity window.**
  `MemoryUpdatePatch` (memory spine), `MemoryRecordUpdateInput` (daemon route
  body), and the `memory.records.update` operator method now carry
  `validFrom`/`validUntil`, threaded to the store's existing three-state window
  semantics, a number sets the bound, an explicit `null` clears it, and an
  omitted field leaves it unchanged. A memory-projection proposal that changes
  only the window previously could not be applied (it reported failed-with-a-
  reason because the patch shape carried no window); it now round-trips end to
  end, wire included.

- **The composition root can configure the exec credential-env scrub.**
  `registerAllTools` gained a `credentialEnvScrub` dep that is threaded straight
  into `createExecTool`, so a consumer can wire its `permissions.exec.*` config
  (master switch + keep-allowlist) at the composition root instead of the scrub
  always resolving to its built-in default. Omitted, behavior is unchanged
  (scrub enabled with the default allowlist).

- **The memory temporal helpers resist `.filter()` misuse.**
  `isMemoryTemporallyActive` and `isPromptActiveMemory` took an optional `now`
  as their second parameter, so passing one directly to `Array.prototype.filter`
  bound the array INDEX to `now`, silently comparing every record's window
  against a near-zero epoch and defeating expiry entirely. Both now carry a
  `...never[]` tail (rejecting the stray argument at the type level) and a
  runtime guard that throws a loud, explanatory `TypeError` when the array
  argument is passed, instead of absorbing it. Wrap for iteration:
  `records.filter((r) => isMemoryTemporallyActive(r))`.

- **The `learning.consolidation.*` config keys are registered in the schema.**
  The nine idle-time memory-consolidation keys were read off the raw user
  `learning` block but had no schema/`DEFAULT_CONFIG` entry, so typed
  `get`/`set` on `learning.*` threw "section 'learning' does not exist". A new
  `learning` config domain (same idiom as the worktree domain) registers them
  with defaults identical to the behavioral contract's
  `DEFAULT_MEMORY_CONSOLIDATION_CONFIG` (a test guards against drift), leaving
  the resolver's behavior unchanged.

- **The per-model tool-format telemetry (`toolFormat` in `snapshotMetrics()`)
  is now actually reachable by consumers.** It was recorded but stranded: no
  package export subpath carried `snapshotMetrics`/its types, and no operator
  method exposed it, only a bare, uncataloged `GET /api/runtime/metrics` route
  existed, invisible to the typed operator client, REST-parity checks, and
  Stage-B mock fixtures. Fixed both ends: (a) `snapshotMetrics` plus its new
  `RuntimeMetricsSnapshot`/`RuntimeMetricsBucket` types and
  `ToolFormatFailureClass` are exported from
  `@goodvibes/engine/platform/platform/runtime/observability`; (b) a new
  `runtime.metrics.get` operator method (typed IO, so the coverage ratchet
  holds at 97 untyped) is cataloged with its handler attached at composition
  time (`registerRuntimeMetricsGatewayMethods`, wired from
  `registerGatewayVerbGroups`, the same descriptor+handler-together idiom
  `flags.graduation.report` uses, so it can never regress to the 501 "cataloged
  but not invokable" defect class; a pin test invokes it through a composed
  catalog). The existing REST binding is unchanged.

## [1.6.1] - 2026-07-09

### Fixed

- The fleet archive verbs (`fleet.archive`, `fleet.unarchive`,
  `fleet.archiveFinished`, `fleet.archived.list`) now carry real
  `OperatorMethodInputMap`/`OperatorMethodOutputMap` entries in the contracts
  package, so remote clients (webui) get typed inputs/outputs instead of the
  `unknown` fallback. The hand-authored-IO-types drift gate
  (`check-foundation-io-types.ts`) covers them.

## [1.6.0] - 2026-07-08

### Added

- **Reactive compact-and-retry in the main session.** When a provider rejects
  a request as exceeding the context window (e.g. openai-codex
  `context_length_exceeded`), the main turn loop now compacts immediately and
  retries the request once, previously it printed "Run /compact" and failed
  the turn. A second rejection in the same turn still surfaces as an error.
- **Learned (observed) context ceilings.** That same rejection teaches the
  registry the endpoint's REAL limit: the rejected request's size is recorded
  per model (persisted alongside user overrides in
  `context-window-overrides.json`) and applied with new provenance
  `observed_limit` whenever it is smaller than the catalog window, so
  compaction thresholds, meters, and the model picker stop trusting
  over-stated catalog values (a catalog can claim 1M where the subscriber
  endpoint enforces ~250k). Self-correcting in both directions: smaller
  rejections lower it, successful requests with larger real billed input
  raise it. New registry APIs: `getObservedContextWindow`,
  `recordContextWindowRejection`, `reconcileObservedContextWindow`;
  `clearModelContextCap` now clears the learned limit too. Agent runs record
  rejections the same way.
- **Fleet archive.** `withFleetArchive(processRegistry)` (applied to the
  runtime's registry) moves FINISHED process subtrees out of the live fleet
  view into a session-scoped archive: `archive(id)` / `unarchive(id)` /
  `archiveFinished()` / `listArchived()` / `archivedCount()`. Only
  all-terminal subtrees can be archived, a finished member of a running
  swarm stays visible. Archived nodes remain fully inspectable. New
  control-plane verbs for remote surfaces (webui): `fleet.archive`,
  `fleet.unarchive`, `fleet.archiveFinished`, `fleet.archived.list`.

### Fixed

- **Agent-completion replay messages no longer repeat.** The event replay
  queue's acknowledgment hooks were never called, so every tracked event
  (agent completed/failed, WRFC state changes) was re-injected into the
  conversation three times with escalating `[Replay][URGENT]` tags long
  after the agent finished. Injection now acknowledges the event, each
  event reaches the conversation exactly once, one turn after it fires.

## [1.5.0] - 2026-07-08

### Added

- **A compaction warning from the model triggers immediate auto-compaction,
  regardless of estimated context usage.** When a provider response reports
  that the model's context window filled up (Anthropic stop reason
  `model_context_window_exceeded`, or raw values like
  `context_length_exceeded` from openai-compatible servers), the orchestrator
  now compacts at the next opportunity, before the next chat call in a tool
  loop, or in post-turn maintenance, even when the local token estimate is
  below the configured threshold and even when the percentage threshold is
  disabled. The provider's own report is authoritative over local estimates,
  matching how the reactive strategy already treats prompt-too-long errors.
  Agent runs get the same behavior (structural compaction immediately after
  the warning response). Ops `OPS_CONTEXT_WARNING` events and compact hooks
  carry the new reason `model-warning`.
- New normalized stop reason `context_overflow` in `ChatStopReason`, plus
  `isContextOverflowSignal` and `CONTEXT_OVERFLOW_RAW_STOP_REASONS` exports
  from the providers module.
- **Persisted per-model context-window overrides.** `ProviderRegistry.setModelContextCap`
  now works for any model (cloud, catalog, custom, or discovered, previously
  local models only), and the override persists under the control-plane config
  dir (`context-window-overrides.json`), surviving restarts and applying to
  every consumer of the same home. New `clearModelContextCap` returns a model
  to its automatic window; new `getModelContextCap` reads the override.
  Overrides apply with provenance `configured_cap`, which remains
  authoritative in `getContextWindowForModel`. New exports:
  `MAX_CONTEXT_WINDOW_OVERRIDE`, `isValidContextWindowOverride`.

## [1.4.1] - 2026-07-07

### Fixed

- **Permission settings are now the authority for command-class risk in the
  exec tool.** The exec guard previously hard-denied every command it
  classified as destructive (`kill`, `killall`, `pkill`, `rm`, `truncate`) or
  escalation (`docker`, `kubectl`, `sudo`, `helm`, …) with
  `Command denied (baseline mode)`, unconditionally, ignoring the user's
  permission configuration entirely, and re-denying commands the permission
  layer had already approved (including explicit prompt approvals). A session
  with exec allowed could not kill a process or run `docker ps`. Class-level
  risk decisions now belong exclusively to the permission layer (mode
  `allow-all`, per-tool `allow`/`prompt`/`deny`, prompts, session approvals);
  the exec layer no longer gates by class in either baseline or AST mode.
- The only remaining unconditional exec-layer denial is a small, frozen
  catastrophic list (`catastrophicReason` in the command classifier): root
  filesystem deletion (`rm -rf /`, `rm --no-preserve-root`), raw disk
  destruction (`dd of=/dev/…`, `mkfs*`, `wipefs`, `shred /dev/…`, redirects
  onto raw disk devices), and fork bombs. Its denial message states the
  pattern that fired and that permission settings do not affect it. This list
  does not grow without an explicit owner decision.
- `guardExecCommand` now honors its `allowedClasses` parameter in baseline
  mode (previously it was consulted only in AST mode). New exports:
  `ALL_COMMAND_CLASSES` and `catastrophicReason` from the command
  normalization module.

## [1.4.0] - 2026-07-07

### Added

- **Server-side turn stop** (`companion.chat.turns.cancel`): a chat client's
  Stop button can now actually stop the daemon, not just its own rendering.
  The turn's provider stream is aborted through a per-turn controller (a stop
  never poisons the session's later turns), any non-empty partial reply is
  persisted honestly (`deliveryState: "cancelled"`, linked to its prompt via
  `inReplyTo`), announced-but-unresolved tool calls are closed with a
  synthetic error result, and the terminal `turn.cancelled` event reaches
  every subscriber of the session stream, a stop issued from one client
  converges on all others. Honest machine-readable refusals: 404
  `NO_ACTIVE_TURN` (benign, the turn finished first), 409 `TURN_MISMATCH`
  (a stale stop must not kill a newer turn); repeat cancels are idempotent.
- **Queue-when-busy sends**: a message posted while another turn is running
  now QUEUES, visible in the transcript immediately with
  `deliveryState: "queued"`, answered in order when the current turn ends, instead of racing a concurrent turn against the same conversation history
  (the previous behavior, which could garble a session's context).
- **Steer** (`companion.chat.messages.steer`): interrupt-and-send-now. The
  message jumps to the front of the pending queue and the active turn is
  cancelled through the same finalization path as an explicit stop, then the
  steered message's turn runs. Queued messages keep their places behind it.
- Assistant messages carry `inReplyTo` (the user message a reply answers):
  transcripts are append-ordered, so with queueing, position stops being a
  reliable pairing signal.
- The interrupted partial (plus an explicit model-facing interruption note)
  is committed to the conversation history, so later turns can reason about
  what the user saw and stopped, which is usually exactly what a follow-up
  or steer refers to.

### Fixed

- Closing a session (or daemon shutdown) mid-turn now finalizes the turn
  through the same cancellation path, honest partial persisted, terminal
  `turn.cancelled` emitted, instead of silently discarding the streamed
  content and leaving subscribers without a terminal event.
- The Home Assistant conversation cancel route stops the in-flight turn and
  keeps the session open (it previously closed the whole session, the only
  available hammer, so the next utterance silently lost its conversation
  context).

## [1.3.3] - 2026-07-07

### Fixed

- The platform-capability classification now recognizes the exact refusal
  message Apple's system SQLite emits ("does not support dynamic extension
  loading"), so macOS compiled binaries report the honest capability limit
  as intended by 1.3.2.

## [1.3.2] - 2026-07-07

### Fixed

- A platform that cannot load SQLite extensions at all (macOS system SQLite in
  a compiled binary) is now reported as an honest capability limit
  (`platformLimitReason` on the vector stats) instead of an error: the daemon
  boots cleanly, semantic memory search falls back to literal matching with the
  reason stated, and fault monitors and release smoke checks no longer fire on
  a condition that is not a fault. A genuinely missing extension file (a real
  packaging defect) still reports loudly as an error.

## [1.3.1] - 2026-07-06

### Fixed
- Test-run suppression no longer silences the terminal bell, it silences only
  desktop notifications and webhooks. The 1.3.0 guard made `notifyCompletion()`
  return early under `NODE_ENV=test` / `GOODVIBES_SUPPRESS_NOTIFY`, which also
  suppressed the in-process terminal bell (a single `\x07` byte to the current
  process's own stdout) that host surfaces rely on as product behaviour. The
  bell now always fires for turns over 5s; only the real `notify-send`/`osascript`
  desktop spawn and real webhook HTTP delivery remain suppressed under test.

## [1.3.0] - 2026-07-06

### Added
- **The knowledge wiki is now honest and compounding, no more silent
  overwrites, and only real evidence resolves an answer gap.** Every
  content-changing node upsert now preserves the prior content in an
  append-only revision history and records what changed, exposed through a read
  path (`listNodeRevisions` / `graph.nodes.history`); a slug- or kind-only
  identity change records a revision instead of dropping the prior identity.
  Activation is gated by a configurable auto-accept confidence threshold and
  always carries honest `reviewProvenance` (auto-accepted / reviewed /
  pending-review / pre-gate / explicit): below-threshold nodes are held as
  drafts and are not served until a `reviewNode` decision accepts them, while
  existing active nodes stay active (pre-gate). Search and the semantic index
  serve only active nodes, so a draft or a stale record can no longer surface as
  an answer. An answer gap resolves only from real repair evidence, a promoted
  fact or an accepted source, with a truthful reason, otherwise it stays open.
  Extractions now carry an `extractorVersion` stamped at the single
  `upsertExtraction` choke point, so advancing `KNOWLEDGE_EXTRACTOR_VERSION`
  re-processes older captures through the existing recompile job. See the
  decision record at `docs/decisions/2026-07-07-knowledge-wiki-honesty.md`.
- **The daemon now runs a model-routed, confidence-gated issue-triage loop over
  the Home Graph, and its data stays walled off from the general knowledge
  store.** The existing `homeGraph.refinement.run` verb gained `triage` and
  `skipGapRefinement` inputs: the loop lists open triageable device-quality
  issues in the resolved Home Assistant space, joins each with its node and Home
  Assistant metadata, asks the configured semantic model to classify each as
  reject or review, auto-applies rejects at or above a confidence threshold
  (default 85, reusing the gap-repair precedent), and records every decision
  with honest provenance. A per-issue decision cache (a fingerprint plus the
  decision) lives on the issue metadata, so a re-run never re-spends a model
  call on an unchanged open issue, and an issue-code-to-rule framework replaces
  the two previously hardcoded codes. The loop operates only on the home-graph
  store and the single resolved Home Assistant space; a proof test seeds a
  non-Home-Assistant space with the same issue code and asserts, byte for byte,
  that a triage run leaves it untouched, the home-graph, wiki, and agent
  knowledge functions share code but never share data, separate stores by
  construction. See the decision record at
  `docs/decisions/2026-07-07-home-graph-issue-triage.md`.
- **One voice across every surface: the voice settings now live in a shared,
  surface-independent place.** The text-to-speech settings (`tts.provider`,
  `tts.voice`, `tts.speed`, `tts.llmProvider`, `tts.llmModel`) read from and write
  to one neutral file, `~/.goodvibes/shared/settings.json`, instead of each
  surface's own settings folder. So a voice chosen in one place, terminal,
  desktop, or the agent, is the voice every surface uses, rather than each keeping
  its own. A surface that has never set a shared voice keeps using its local
  setting, so existing setups are unchanged; a shared value simply wins once one is
  set. `ConfigManager.describeConfigKeySource(key)` reports which layer a value came
  from (shared / project / global / default), so the resolution order is
  inspectable, not just documented. See the decision record at
  `docs/decisions/2026-07-06-shared-voice-config-tier.md`.
- **The knowledge packet now discloses when it was cut short, on the wire.** The
  `knowledge.packet` result carries `truncated`, `totalCandidates`, `droppedCount`,
  `droppedForBudget`, and `budgetExhausted`, so a preview of a capped packet can no
  longer read as the complete matched set. `droppedForBudget` / `budgetExhausted`
  separate candidates the token budget actually forced out from those left off by
  the item-count cap, so "N omitted to fit the budget" is only ever said when the
  budget was truly the limit.
- **A memory search result reports the recall confidence floor it was judged
  against.** The honest search envelope carries `recallFloor`, so a surface can
  state "below the N% recall floor" from the result instead of hardcoding the number
  and silently drifting if the floor is retuned.
- **Home Assistant conversations now stream incrementally instead of arriving all
  at once.** The `conversation/stream` route used to emit a single terminal SSE
  frame after the whole turn finished; it now bridges the chat manager's existing
  per-turn events into the stream and emits incremental delta frames, each
  carrying the new chunk and the running accumulation, as the model produces
  text. The terminal-frame contract is unchanged: exactly one final/error frame
  is still emitted last, so older consumers that ignore delta frames are
  unaffected. A throwing listener cannot break the turn.

### Fixed
- **A newer client against an older daemon that does not serve a memory
  operation now says so plainly, instead of reporting an existing record as "not
  found."** The wire client distinguishes the two kinds of 404 by response code:
  a record-missing 404 carries the shared `MEMORY_RECORD_NOT_FOUND` code and
  folds to `null`, while any other 404, a route-not-found from an older daemon,
  or a bare legacy 404 with no code, is treated as method-unavailable and
  rejects honestly with the one canonical unavailable-verb message, never a
  silent `null`. This closes the version-skew path the memory-over-the-wire
  feature advertises. A shared `classifyMemoryWireError` discriminator is the
  single classifier the transports reuse. See the decision record at
  `docs/decisions/2026-07-06-memory-wire-full-detach.md`.
- **The memory recall-snapshot note now matches the established freshness
  vocabulary.** A stale snapshot reads "may be stale … 45s ago" (lowercase, hedged,
  whole seconds) rather than "STALE … 45000ms ago", matching the wording used
  elsewhere. The note also labels its record count honestly against how the snapshot
  was captured: an unfiltered browse capture is described as "in the browse set
  (unfiltered, recall floor not applied)" rather than mislabeled "recall-eligible",
  which only a recall-filtered capture earns.
- **A fresh daemon home's default model now resolves without waiting on the
  network.** The default `openrouter:openrouter/free` model only appeared in the
  registry once the models.dev pricing catalog had loaded over the network, so
  on a brand-new daemon home (or offline) `getCurrentModel()` threw and crashed
  `GET /api/providers/{id}/usage`. The provider registry now recognizes the
  well-known default directly, if the configured model belongs to a registered
  provider that already lists it, the registry synthesizes a minimal entry on
  the spot instead of waiting for the catalog, and the usage-snapshot builder
  degrades an unresolvable current model to an honest response rather than an
  unhandled exception. A genuinely wrong model reference still fails the same way
  as before, so this does not paper over real misconfiguration.
- **Test runs no longer fire real desktop notifications or webhook requests.**
  `notifyCompletion()` and the webhook notifier used to shell out to
  `notify-send` / `osascript` and post real webhook HTTP requests with fixture
  text under `bun test`. Both now no-op when `NODE_ENV==='test'` or
  `GOODVIBES_SUPPRESS_NOTIFY` is set, with a `force` opt-in for the tests that
  specifically exercise the delivery layer itself.

## [1.2.0] - 2026-07-06

### Added
- **Memory over the wire is now complete, so a client surface fully detaches from
  the store file.** The daemon's memory API gained the rest of the operations a
  surface needs: list/browse records, scored semantic search, edit a record's
  content or scope, read and create links between records, the review queue, and
  bundle export/import. Combined with the operations that already existed
  (add/search/get/review/delete), a surface adopted to a daemon now reaches ALL of
  its memory over the wire and never opens the database file, closing the last
  paths that still read a divergent local copy. Rebuilding the semantic index stays
  a host/admin action (the daemon keeps its own index current and offers an admin
  rebuild route) rather than a per-client operation, ruled explicitly. Semantic
  search accepts the same filters as literal search, and a result ranked without a
  vector match reports that honestly. Surfaces pinned to an older daemon that
  predates one of the new operations get a clear stated error, never a silent
  fall-back to the local file.
- **A synchronous prompt builder can inject fresh memory without blocking on the
  network.** Because per-turn recall reads memory over the wire (asynchronous) but
  the prompt is assembled synchronously, the memory client keeps a freshness-stamped
  snapshot: an async pre-turn refresh captures the recall-eligible records, and the
  synchronous prompt build reads the cached snapshot with an honest note about how
  old it is and where it came from. Before the first refresh the snapshot is empty
  and says so; past its freshness window it is flagged stale with a stated reason, never a silent empty that reads as "nothing was ever stored." See the decision
  record at `docs/decisions/2026-07-06-memory-wire-full-detach.md`.
- **One shared text-to-speech engine now powers every surface's spoken output.**
  The live speech pipeline, splitting a reply into sentences, batching and
  merging them into a bounded number of concurrent requests to the speech
  provider, retrying a failed request with backoff and honestly skipping ahead
  rather than losing the rest of the reply, and knowing when to let speech
  finish naturally versus cut it off immediately on interrupt, used to be
  copied by hand between the terminal app and the agent. It now ships once in
  the SDK behind a small pluggable interface (an "audio sink") that only has to
  play, stop, and report when it's drained; the terminal surfaces keep their
  existing subprocess-based audio players as sinks, unchanged, and a browser
  sink is documented so a browser-based build can speak with the exact same
  behavior. See the decision record at
  `docs/decisions/2026-07-06-spoken-turn-tts-policy-sdk-hoist.md`.

## [1.1.0] - 2026-07-06

### Added
- **Cross-surface memory served by the daemon**, the daemon now hosts the one
  canonical memory store and serves it over its HTTP API, so no surface (TUI,
  agent, or web UI) opens the memory database file directly; a client surface
  reads and writes memory over the wire instead. This closes a real corruption
  risk: the underlying store rewrites the whole file on every save with no
  locking, so two processes writing it directly could clobber each other. The
  same recall-honesty rules apply everywhere memory is reached, a search that
  can't consult its semantic index falls back to a plain scan and says so
  (never a silent empty result), and stale or contradicted records are excluded
  and counted rather than served quietly. Offline surfaces with no daemon keep
  working exactly as before, reading and writing their local store directly.
- **The daemon can now serve the web UI itself, same-origin or cross-origin, both off by default.** Turning on same-origin serving points the daemon at a
  built web UI bundle and it serves the app from its own address, so the
  browser never has to reach a different origin at all; the app still
  authenticates every API call with a token, so serving the bundle itself
  leaks no data. Turning on the separate cross-origin allowlist lets specific,
  explicitly listed origins (never a wildcard) call the daemon from elsewhere;
  requests from any other origin are refused. Neither setting changes any
  route's authentication or admin requirements, and the existing local-only
  default is unchanged unless one of these is turned on. See the decision
  records at `docs/decisions/2026-07-07-webui-cross-origin-deployment.md` and
  `docs/decisions/2026-07-07-web-push-subscriptions.md`.
- **Chat conversations support regenerate and edit-with-branching, with full
  history kept.** A user can now ask for a fresh answer to the same message, or
  edit an earlier message and continue from there. In both cases the earlier
  turns are marked as superseded and kept, never deleted, so the prior answer
  or original wording is always still there to look back on; a new answer is
  generated from the edited or retried point forward.
- **Browser push (Web Push) notifications**, a browser or installed web app
  can now subscribe to receive approvals and completions as push
  notifications, with a full subscribe/list/unsubscribe/test-send lifecycle.
  The daemon generates its own signing key the first time it's needed and
  stores it the same way it stores any other credential, the private signing
  key is never written to config, never logged, and never handed back by any
  read; only the public key needed to create a subscription is served. Each
  notification is encrypted before it's sent, using the standard Web Push
  encryption scheme with no new third-party dependency. If a device has no
  subscriptions, that's reported honestly as an empty result rather than a
  fake success, and a subscription the browser has revoked is cleaned up
  automatically. See the decision record at
  `docs/decisions/2026-07-07-web-push-subscriptions.md`.

### Fixed
- **Artifact uploads now state their real size limit when they're refused, and
  no longer stall the connection afterward.** An upload that's rejected for
  being too large used to report a bare "too large" message and could leave
  the connection in a state where the next request on it stalled for several
  seconds; refusals now say the actual byte limit that was exceeded, and the
  rest of the oversized upload is always fully read and discarded before
  responding, so the connection stays healthy for whatever the client sends
  next. Ordinary, correctly-sized uploads are unaffected.

## [1.0.0] - 2026-07-06

First stable release. `1.0.0` stabilizes the public operator/peer contract, the
runtime and platform surfaces, and the nine `legacy-package:goodvibes-*` workspace
packages, all published together in lockstep. It closes the goodvibes-tui
evolution arc: the SDK is now the one platform substrate shared by
the TUI, the agent fork, and the browser web UI, sessions, config, memory, and
presentation are cross-surface by construction, reached through one daemon.

This release also executes the two breaking removals that were deliberately
parked for the major bump (the `danger.daemon` alias and the TUI staged-switch
scaffolding); see **Removed** and **Migration**.

### Added
- **One-broker session spine**, a single canonical session identity spine
  (`SurfaceKind` unification, expanded `SharedSessionKind`, project-as-data) with
  the `sessions.register` wire method through the full contract pipeline, a boot
  migration importer that folds legacy per-surface stores into one home store,
  and one extracted SDK session-spine surface client + read facade
  (`./platform/runtime/session-spine`). Register is idempotent; the union view
  dedups a surface's own wire-mirrored session; restart survival is proven.
- **Daemon is a system service**, detached spawn by default with opt-in
  in-process embedding (`daemon.enabled`, default on), a version-compatibility
  gate on adopt-or-start (refuse an incompatible daemon), and honest launchd
  restart (unload-then-load).
- **Control-plane read + lifecycle verbs over the wire**, `fleet.*`,
  `checkpoints.*`, `sessions.search`, `sessions.detach`, per-hunk approvals,
  catalog-driven invoke input validation, and SSE domain-scoped delivery for the
  broadcast fan-out. Typed I/O for the fleet/checkpoints/sessions.search/detach
  verbs.
- **Presentation contract hoisted into the SDK** (`./platform/presentation`), glyphs, tones, spinner frames, and waiting/thinking wording as one
  cross-surface source, so every surface renders identically.
- **External calendar connectivity**, READ machinery (ICS parser, an honest
  RRULE subset, a feed-subscription store) plus OAuth 2.0 provider connectivity
  for Google Calendar API v3 and Microsoft Graph over auth-code+PKCE and
  device-code. Unconfigured providers refuse honestly (`client-not-configured`)
  rather than faking success.
- **Delete-means-delete**, real hard-delete for companion chat plus a new spine
  `sessions.delete` verb; delete can never resurrect (map-delete, drain pending
  saves, then unlink; routes flush the broker sync before responding).
- **Config sharing across surfaces**, a daemon-served shared config tier so
  a provider configured once is visible everywhere, reached through the existing
  `config.get`/`providers.*` plus one new admin-scoped, `read:config`-scoped
  credential-status read method. API keys stay env-only; the config snapshot stays
  secret-free; unavailable reads report an honest degraded state rather than a
  stale confident value.
- **Memory unification**, one canonical cross-surface `MemoryStore` (a fact
  learned on one surface recalls on another), with the agent's recall-honesty
  discipline raised to the cross-surface contract (semantic-by-default; an
  unavailable index falls back to literal *with a stated reason*, never a silent
  empty; the injection floor is tied to the store's real baseline). `VIBE.md` is
  re-framed as a rendered projection of persona/constraint records rather than a
  separate source of truth.
- **Core-verb command spec**, an SDK-owned canonical verb vocabulary
  (`packages/contracts`) with a conformance lint that keeps shared verbs identical
  across surfaces, plus fixes to the worst-class collisions (schedule
  triple-meaning, memory fragmentation, the agent `/session` orphan).
- **Consolidated local-SDK overlay tool**, one SDK-shipped `scripts/engine-dev.ts`
  that enumerates the workspace packages (all nine, including
  `@goodvibes/engine/contracts`); consumers reduce to a one-line alias, closing
  the contracts re-sync gap.

### Changed
- **BREAKING**: several operator method ids were renamed to conform to the
  core-verb vocabulary (e.g. `watchers.patch` → `watchers.update`). Consumers move
  in lockstep with this release; there are no deprecation aliases (this is the
  major bump).
- The `TASKS` read-only boundary is documented as a deliberate design decision
  (not a drift bug).

### Fixed
- **Uncataloged-method 404 now carries a machine code**, the
  "method unavailable" family is distinguished by code everywhere instead of by
  string-matching prose; `NOT_INVOKABLE` behavior is unchanged.
- Idle-empty reaper never closes a live surface session; honest reopen-on-heartbeat.
- Steer to a closed session is rejected with `409 SESSION_CLOSED`; the closed-session
  guard closes the follow-up/submit gap.
- Session `kind` is an OPEN enum on READ so mixed-version records don't blank the
  list (register input stays strict).

### Removed
- **BREAKING**: the deprecated `danger.daemon` config alias for `daemon.enabled` is
  removed (see `docs/decisions/2026-07-05-daemon-by-default.md`).
  `resolveDaemonEnabled`'s signature and 7 existing callers are unchanged.
  `danger.daemon` is no longer a valid `ConfigKey`.
- **BREAKING**: the TUI staged-switch scaffolding for the session-spine conversion
  is retired; the converted spine-client path is the standing path. The legitimate
  embedded/offline daemon topology is preserved (it was never staging scaffolding).

### Migration
- A config migration (`platform/config/migrations.ts`, wired into
  `ConfigManager.load`) preserves any existing explicit `danger.daemon: false` by
  rewriting it onto `daemon.enabled: false` at load time, so the legacy off-switch
  is never silently flipped on. `unset`/`true` need no rewrite (daemon defaults on).

## [0.38.0] - 2026-07-04

A broad batch from the goodvibes-tui evolution effort: the SDK becomes an
observability and orchestration substrate, a queryable process registry over
every runtime concern, workstream orchestration beyond fixed chains, passive
knowledge injection for both turn loops, and a repo code index.

### Added
- `@goodvibes/engine/platform`: **fleet process registry** (`./platform/runtime/fleet`), `createProcessRegistry` composes the EXISTING managers (agents, WRFC chains,
  orchestration, schedules, triggers, watchers, workflows, background processes,
  automation jobs, code index) into one queryable tree of `ProcessNode`s with
  derived states, per-node usage/cost, coalesced subscription ticks, and verbs:
  `interrupt`, `kill` (cascade), `steer`, `resume`, `dispose`. Zero new store
  state, the registry is a view, not a second source of truth.
- `@goodvibes/engine/platform`: **conversation snapshot bridge + steer**, `AgentManager.getConversationSnapshot`, `AgentOrchestrator.setConversationSink`,
  message-bus `steer` verb (verbatim injection at drain; consumption event emitted
  only AFTER a successful chat), `ProcessState 'interrupted'`,
  `AgentRecord.terminationKind`.
- `@goodvibes/engine/platform`: **orchestration engine** (`./platform/orchestration`), Workstream/Phase/WorkItem model with float-ordinal phase insertion, capacity-slot
  scheduler, resume-prefix replay keyed (itemId, phaseId) with crash-artifact
  reconciliation (in-phase items re-queue on import), budget refuse-not-kill +
  `updateBudget` recovery, `fromChainSpec` compat, and the planner's
  `PlanProposal` (`assemblePlanProposal` / `singleItemProposal`).
- `@goodvibes/engine/platform`: additive `Tool.execute(args, opts?: { signal? })`, cooperative cancellation reaches exec/fetch child processes (closing a
  previously deferred gap).
- `@goodvibes/engine/platform`: **passive knowledge injection for BOTH turn loops**, per-turn budgeted retrieval (default 800 tokens, relevance floor 95) composed
  fresh on every LLM roundtrip (including chat retries), gated by the
  `agent-passive-knowledge-injection` flag; honest per-turn records
  (`TurnInjectionRecord`: query, candidates, injected ids, dropped-for-budget,
  token cost) in bounded rings, `AgentRecord.turnInjections` and
  `Orchestrator.getTurnInjections()`; `OrchestratorCoreServices.memoryRegistry`
  seam via `setCoreServices`.
- `@goodvibes/engine/platform`: **repo code index** (`CodeIndexStore`), tree-sitter chunking, bounded gitignore-aware walk (nested .gitignore honored),
  hash-gated incremental rebuilds, honest lexical/semantic labeling with
  embedding-provider identity pinned per build (mismatch degrades to lexical with
  a rebuild hint), sqlite-vec backend, fleet `code-index` node; auto-start off by
  default.
- `@goodvibes/engine/platform`: **pause↔resume through the registry**, schedules,
  triggers, and automation jobs report `'paused'` (previously mislabeled
  `'killed'`), expose `resumable`, and `ProcessRegistry.resume()` re-enables them;
  `/schedule`-managed AutomationManager jobs now surface in the fleet tree.
- `@goodvibes/engine/platform`: `ConfigManager.removeCategoryKey`, clearing a
  category override (e.g. a feature-flag entry back to its default) was a silent
  no-op via merge; explicit removal now persists across reload.

### Fixed
- Stalled/killed false positives in fleet derivation (executing-tool exemption;
  controller-driven gating/committing phases no longer derive killed).
- WRFC rollup double-counting in aggregates (leaf-only accounting).
- Engine resume lost mid-phase items permanently (blocker class: 'in-phase'
  deserialized verbatim occupied capacity forever), reconciled to pending with
  agent id cleared on import.
- Zombie chains reimported after restart with an all-dead agent roster are
  reaped terminal at import (resurrection-safe: any live member skips the reap).
- Killed-run dirty residue can no longer be swept into the next workstream's
  file-scoped commit, launch-dirty paths are content-hashed and excluded from
  scoped commits unless the run actually modified them; all-excluded commits are
  skipped with an honest recorded note.
- Code index reroot-during-build race (epoch-guarded abort; no cross-root
  writes), honest chunk counters, split file-cap vs total-byte-cap skip
  accounting (256MB bound now disclosed).
- Session-wire mixed-version tolerance, enum leg: response/output
  validation now treats a session record's `kind` as an OPEN enum on read, so a
  mixed-version daemon emitting a kind an older reader does not model no longer
  blanks the entire `sessions.list` envelope (per-record tolerance; the normalizer
  still backfills display). `sessions.register` input stays strict (unknown kind
  still 400s).
- Idle-empty reaper no longer closes LIVE surface sessions: a register
  heartbeat advances `lastActivityAt`, idle-empty exempts sessions with any
  participant seen within the idle window, and a SYSTEM-reaped session
  (`metadata.closeReason = 'idle-reaped'`) auto-reopens on the next heartbeat while
  a user/surface close stays closed with an honest conflict.
- Steer/follow-up routing to surface-backed sessions: a steer or
  follow-up to a surface-managed session with a live registered participant now
  queues for the surface (`mode: 'queued-for-surface'`, no daemon executor spawn);
  surfaceless sessions keep the executor path.

### Notes
- `ProcessState` gains `'paused'` and `'interrupted'` (additive; stale consumers
  render unknown-state fallbacks).
- Automatic code-index injection into turns and tool-site reindex
  hooks are deliberately deferred in this release.

## [0.37.2] - 2026-07-04

### Fixed
- `@goodvibes/engine/platform`: **checkpoint creation no longer aborts in repos whose top-level `.gitignore` lists `.goodvibes/`** (which the goodvibes TUI itself writes at startup), the side-git staging pathspec explicitly named `.goodvibes` in an exclude, triggering git's ignored-path abort and disabling ALL checkpointing in git repos. The redundant pathspec is removed; the checkpoint store's own `.goodvibes/.gitignore` self-ignore (written before any staging can run) is sufficient.
- `@goodvibes/engine/platform`: **per-hunk approval selections are honored end-to-end**, `ApprovalBroker.requestApproval()` dropped `modifiedArgs` from prompt decisions in both its local-prompt bridge and `resolveApproval()`, so "Apply selected" executed the full unfiltered edit. The field now threads through; regression test drives the real broker→PermissionManager→executeToolCalls pipeline (the pre-existing test bypassed the broker).

## [0.37.1] - 2026-07-03

### Fixed
- `@goodvibes/engine/platform`: **WorkspaceCheckpointManager operations are now serialized** through an internal mutex, a background agent completing during a restore's read-tree/checkout-index window could previously interleave an auto-snapshot's `git add -A` and silently corrupt the restore (timing-dependent; found by adversarial review, proven with an injected race).
- `@goodvibes/engine/platform`: **checkpoint retention GC genuinely reclaims disk**, checkpoint commits are now parentless (lineage lives in the manifest), so pruned refs' objects become unreachable and `git gc --prune=now` frees them (measured 64.6% object-store shrink in the test); previously the linear parent chain kept every pruned commit alive and the store grew unbounded.

## [0.37.0] - 2026-07-03

An early stage of the goodvibes-tui evolution effort, focused on reversibility. The headline is the workspace checkpoint engine, cheap whole-workspace snapshots and rewind, with zero pollution of the user's git state.

### Added
- `@goodvibes/engine/platform`: **WorkspaceCheckpointManager** (`./platform/workspace`), a hidden side git repository (isolated `GIT_DIR`, the workspace as work-tree) provides content-addressed whole-workspace checkpoints: automatic snapshots at turn and agent-run boundaries (subscribing to existing TURN_*/AGENT_COMPLETED events), named manual checkpoints, checkpoint-to-checkpoint and checkpoint-to-working-tree diffs, and whole-workspace restore with a default safety checkpoint. Never touches the user repo's HEAD/index/stash (proven byte-identical in tests); works in non-git directories; honors .gitignore; bounded retention via the existing RetentionPolicy with ref-deletion GC. Constructed in `createRuntimeServices` and exposed on `RuntimeServices`.
- `@goodvibes/engine/platform`: permission prompts can modify tool arguments, `PermissionPromptDecision`/`PermissionCheckResult` gain optional `modifiedArgs`, and the edit tool executes the approved subset, enabling per-edit accept/reject at the approval gate (whole-file `write` stays all-or-nothing for now).

### Fixed
- `@goodvibes/engine/platform`: **compaction now accounts for completed subagent work**, two build sites filtered agent records with a premature active-only predicate, so a compaction summary after agents built a whole project claimed "no completed tool work". Completed agent runs (task, files touched, outcome) now reach the compaction sections.

### Notes
- The `wcp_` workspace-checkpoint namespace is deliberately distinct from compaction's `cpt_` conversation snapshots and the generic retention `CheckpointRecord`.

## [0.36.0] - 2026-07-03

An early "trust repairs" round from the goodvibes-tui live-dogfooding effort: every fix closes a defect reproduced against v1.0.0 of the TUI where the SDK reported something other than the truth to the model or the user.

### Added
- `@goodvibes/engine/platform`: `STREAM_RETRY` TurnEvent, in-flight provider `chat()` retries (the withRetry backoff path) now emit an observable event with attempt/max fields so consumers can render honest "reconnecting" state instead of a frozen spinner.
- `@goodvibes/engine/platform`: optional `usage` payload on `AGENT_COMPLETED` events, and `AgentRecord.usage`/`toolCallCount` are now populated with real values on completion, including WRFC owner agents, which aggregate usage across every child agent in the chain (previously permanent zeros).
- `@goodvibes/engine/platform`: WRFC auto-commit policy config (`off | scoped | all`, default `scoped`) and a `paths` parameter on `AgentWorktree.commitWorkingTree`.
- `@goodvibes/engine/platform`: bounded WRFC transport-failure retry (default 1, configurable) with an observable chain failure state carrying the reason, a chain whose agent transport dies can never again evaporate silently.

### Fixed
- `@goodvibes/engine/platform`: **Tool failures no longer masked as "Unknown error"**, `ConversationManager.addToolResults` discarded `result.output` whenever `success` was false, so a failing test suite's exit code/stdout/stderr (which the exec tool returns faithfully in `output`) never reached the model. Output is now always preserved; the exec tool additionally sets a top-level one-line `error` summary when any command fails.
- `@goodvibes/engine/platform`: **Output truncation now preserves the tail** (head 20% + tail 80%) instead of keeping only the head, test runners print failures at the end, so head-only truncation kept the progress dots and silently dropped the failing assertion. The honest truncation marker is unchanged.
- `@goodvibes/engine/platform`: **WRFC auto-commit no longer sweeps the whole dirty working tree**, commits are scoped to the files the chain actually touched (from its own edit ledger), with full untruncated commit messages. Unrelated dirty/untracked files are left alone.
- `@goodvibes/engine/platform`: the exec phase timeout now honors a caller-supplied `timeout_ms` larger than the phase default, so long full-suite runs are not killed at the generic deadline.

### Notes
- Known follow-ups (documented, non-blocking): scoped-commit deletion paths must be repo-relative (absolute/'./'-prefixed self-reports are dropped, failing safe); the transport-retry budget is chain-global; `isTransportFailureMessage` deliberately matches broad substrings and can over-retry (bounded). Cooperative cancellation (AbortSignal through `Tool.execute`) remains unwired for all phased tools, an orphaned-child-process risk recorded for that release.

## [0.35.0] - 2026-06-30

Full deep-review audit of the SDK: 55 adversarially-verified findings fixed across all 10 subsystem areas (providers, core orchestrator/compaction, agents/WRFC, runtime, channels/operator, tools/mcp/permissions/hooks, transports/contracts, data subsystems, cross-cutting).

### Added
- `@goodvibes/engine/platform`: `inferFallbackContextWindow` and `FALLBACK_CONTEXT_WINDOW` are now exported from the public `./platform/providers` entrypoint so consumers can share the family-aware pre-catalog context-window fallback instead of hardcoding their own.

### Fixed
- `@goodvibes/engine/platform`: **Tool-loop circuit breaker never terminated the loop**, the breaker set `continueLoop = false` which was then unconditionally clobbered by `continueLoop = results.continueLoop` on the next line (orchestrator-turn-loop.ts), so a model repeatedly producing all-failing tool calls looped until the iteration cap instead of tripping the breaker.
- `@goodvibes/engine/platform`: **Auto-compaction safety buffer is now scaled to the context window** (capped at a window fraction) instead of a flat 15k, which forced near-constant compaction on small/medium windows; the buffer remains an independent backstop on large windows regardless of the percentage threshold.
- `@goodvibes/engine/platform`: **`getContextWindowForModel` now honors a user `configured_cap` before the OpenRouter fuzzy lookup**, so an explicit cap is no longer silently widened by a fuzzy id match; and the method floors its result so a 0/NaN window can never poison budget math.
- `@goodvibes/engine/platform`: **McpClient no longer auto-restarts after an intentional disconnect** (which spawned orphan server processes); restart is gated on an intentional-close flag.
- `@goodvibes/engine/platform`: **Registering a transport middleware no longer silently disables HTTP retries** or reclassifies `HttpStatusError`; the retry policy applies through middleware.
- `@goodvibes/engine/platform`: **`openContractRouteStream` now threads the dynamic `getAuthToken` resolver**, so operator/telemetry SSE streams refresh auth instead of opening with a stale (or missing) token.
- `@goodvibes/engine/platform`: Anthropic/Gemini SSE assembly now flushes a trailing un-terminated `data:` line so the final `message_delta`/`usageMetadata` event is not dropped on abrupt close.
- `@goodvibes/engine/platform`: capability-resolution cache key now includes the provider's self-declared capabilities (no cross-call poisoning); image tokens are counted in both `estimateConversationTokens` and the recent-conversation compaction budget; the daemon HTTP route handlers return the structured `StructuredDaemonErrorBody` contract via `jsonErrorResponse`; the error-category classifier uses word boundaries (no false `authentication` match on "authorization"); and the platform/daemon-api error classifiers were de-drifted. Plus numerous DRY, dead-code, error-handling, and type-safety fixes across the listed areas.

## [0.34.2] - 2026-06-29

### Fixed
- `@goodvibes/engine/platform`: Fixed a tool-loop circuit-breaker infinite loop introduced in 0.34.1. The 0.34.1 DRY consolidation moved the `isActiveAgent` predicate into `compaction-sections` and had the orchestrator turn-loop modules (`orchestrator-context-runtime`, `orchestrator-tool-runtime`) and `context-compaction` import it from there. That pulled the heavy `compaction-sections` module into the turn-loop import graph and created a circular dependency, leaving the circuit-breaker threshold constant in its temporal dead zone (undefined) at runtime, so the breaker never tripped and a model that repeatedly calls a missing/failing tool would loop forever instead of failing with `tool_loop_circuit_breaker`. `isActiveAgent` now lives in the dependency-free leaf `tools/agent/predicates`, and a regression guard (`test/orchestrator-active-agent-cycle.test.ts`) prevents the cyclic import from returning.

## [0.34.1] - 2026-06-29

### Fixed
- `@goodvibes/engine/platform`: Agent progress no longer firehoses raw model output. The orchestrator stream handler overwrote `record.progress` (surfaced as `RuntimeAgent.latestProgress`) with the last ~100 chars of raw streamed output on every delta, clobbering the concise status strings ("Turn N · <tool>", "Thinking…"). Live output already flows via `record.streamingContent` / `emitStreamDelta`; progress now retains its last meaningful status.
- `@goodvibes/engine/platform`: Family-aware context-window fallback for unknown/new public models (Gemini 1M, Claude 200k, Grok 256k, GPT-5/4.1 400k, o-series 200k) instead of a flat default, plus a `> 0` guard so a `context: 0` from the live catalog no longer propagates as a zero window (which silently disabled auto-compaction). `capabilities.ts` context-window data corrected (xAI 256k, o-series 200k, gpt-5/4.1 400k) and made consistent with the fallback.
- `@goodvibes/engine/platform`: WRFC config now validated with `Number.isFinite` (a NaN `maxFixAttempts` previously made the fix loop never terminate); defaults aligned to the schema.
- `@goodvibes/engine/platform`: WRFC gate-failure handling, a global gate failure now spawns exactly one gate-fixer instead of one per concurrent chain racing the shared project tree (orphan-safety re-check added).
- `@goodvibes/engine/platform`: Anthropic thinking-budget `max_tokens` bump is now clamp-aware (no longer risks exceeding the model output cap).
- `@goodvibes/engine/platform`: `isRecord` array-semantics bug fixed, two copies (`mcp/client.ts`, `runtime/transports/http-helpers.ts`) wrongly treated arrays as records; all copies now use one canonical guard.

### Added
- `@goodvibes/engine/platform`: `WORKFLOW_SCORE_REGRESSION` workflow event (advisory), distinct from `WORKFLOW_CASCADE_ABORTED`, which was previously overloaded for both a real abort and an advisory score-regression signal.
- `@goodvibes/engine/platform`: Session lineage now records the original task (`originalTask` was previously always undefined in the compaction handoff).

### Changed
- `@goodvibes/engine/platform`: Large internal DRY consolidation (no public API change): shared SSE line-buffer + Anthropic/OpenAI stream assembly, JSON TTL-cache scaffolding, provider error helpers, context-usage/section-token accounting, config range-validator factories, read-model projection helpers, and `isRecord`/`sleep`/fetch-timeout utilities.

## [0.34.0] - 2026-06-20

### Added
- `@goodvibes/engine/platform` / `@goodvibes/engine/contracts`: Published 17 new operator method contracts so daemon-connected agents can detect and invoke them through the standard operator method protocol. These are additive, typed contract descriptors (no breaking changes to existing methods).
  - **Channels** (new methods under the existing `channels.*` namespace): `channels.inbox.list` (provider inbound feed, Slack/Discord DMs, email threads; read-only), `channels.routing.list` / `channels.routing.assign` / `channels.routing.delete` (daemon-persisted channel-to-profile routing), and `channels.drafts.list` / `channels.drafts.get` / `channels.drafts.save` / `channels.drafts.delete` (server-side channel draft sync; webhook values must be transmitted redacted).
  - **Email** (new `email.*` namespace, scopes `read:email` / `write:email`): `email.inbox.list`, `email.inbox.read` (read-only IMAP via BODY.PEEK), `email.draft.create` (IMAP Drafts append), and `email.send` (SMTP send, marked `dangerous`, requires `confirm: true`).
  - **Calendar** (new `calendar.*` namespace, scopes `read:calendar` / `write:calendar`): `calendar.events.list` / `calendar.events.get` / `calendar.events.create` and `calendar.ics.import` / `calendar.ics.export` (CalDAV-backed; writes require confirmation).
  - Mutating methods use `access: 'admin'` with `write:*` scopes; irreversible/destructive methods (`email.send`, routing/draft deletes) are flagged `dangerous`. Read methods use `read:*` scopes. The SDK publishes the contract surface only; daemon-side handlers implement the behavior.

### Security
- Cleared 6 high-severity advisories in build/test/optional transitive dependencies (no runtime SDK code change): added `overrides` pinning `form-data` to 4.0.6 (GHSA-hmw2-7cc7-3qxx), `ws` to 8.21.0 (GHSA-96hv-2xvq-fx4p), and `undici` to 7.28.0 (GHSA-vmh5-mc38-953g, GHSA-vxpw-j846-p89q, GHSA-hm92-r4w5-c3mj); bumped the `@cyclonedx/cyclonedx-npm` SBOM dev tool from 4.2.1 to 5.0.0 (GHSA-v75r-vx73-82pj). See `overridesRationale` for per-pin justification.

## [0.33.38] - 2026-06-12

### Added
- `@goodvibes/engine/daemon-api` / `@goodvibes/engine/platform`: Added cursor-based pagination on 4 list endpoints: `GET /api/automation/jobs`, `GET /api/automation/runs`, `GET /api/knowledge/sources`, `GET /api/knowledge/nodes`. Pass `?limit=N&cursor=<opaque>` to activate; omit both params for the legacy array response (backward compatible). `GET /api/sessions` returns the session broker snapshot only (the integration helper is consumer-supplied and cannot be range-queried in daemon-api). New types: `PaginatedResponse<T>` (exported from `@goodvibes/engine/daemon-api`). New helpers: `encodeCursor`, `decodeCursor`, `paginateItems`, `hasPaginationParams`. Paginated responses return `{ items, hasMore, nextCursor? }`; invalid cursors return HTTP 400 matching the existing error contract. `paginateItems` now accepts an optional `getCreatedAt` extractor: when a cursor's item has been deleted mid-walk, the stable timestamp is used to locate the insertion point instead of restarting from index 0. `paginateItems` also accepts a `PaginateItemsOptions` argument (with `descending` flag) for stores sorted newest-first. Insertion-point recovery is **active** on `GET /api/knowledge/sources` and `GET /api/knowledge/nodes` (via `KnowledgeSourceRecord.updatedAt` / `KnowledgeNodeRecord.updatedAt`, matching the store's `byUpdatedAtDesc` sort order; if an item is updated mid-walk its `updatedAt` increases and its old position vanishes, the insertion-point scan handles this identically to a deletion) and `GET /api/automation/runs` (via `AutomationRunLike.queuedAt`, descending order). `GET /api/automation/jobs` uses restart-from-0 fallback because `AutomationJobLike` exposes no timestamp field at the SDK boundary.
- `@goodvibes/engine/transport-realtime`: Added `ConnectorTransportEvent` discriminated union and
  `onTransportEvent` callback to `RuntimeEventConnectorOptions`. The connector now dispatches typed
  `TRANSPORT_CONNECTION_STATE`, `TRANSPORT_RECONNECT_ATTEMPT`, and `TRANSPORT_BACKPRESSURE` events
  directly to `onTransportEvent` in addition to the existing dedicated callbacks. Subscribe to
  `onTransportEvent` to receive a unified stream of observability events suitable for forwarding to
  a UI state store or event bus.
- `@goodvibes/engine/platform` / `events/tasks.ts`: Added `BATCH_JOB_PROGRESS` and `EXPORT_PROGRESS`
  progress event contracts. `operationId` on both is operation-scoped (not task-scoped); see
  `lifecycle.ts` for the guard.
- `@goodvibes/engine/platform` / `events/knowledge.ts`: Added `KNOWLEDGE_INGEST_PROGRESS` progress event
  contract. `operationId` is operation-scoped; see `lifecycle.ts` for the guard.
- `@goodvibes/engine/platform` / `events/transport.ts`: Added `TRANSPORT_BACKPRESSURE`,
  `TRANSPORT_CONNECTION_STATE`, and `TRANSPORT_RECONNECT_ATTEMPT` members to the `TransportEvent`
  union.
- `@goodvibes/engine/errors`: Added `EngineErrorCode` string-literal union, `EngineErrorCodes` const object,
  `isErrorCode()` type guard, and `isKnownErrorCode()` helper for exhaustive consumer pattern-matching.
  The `code` field on `GoodVibesError` is now typed as `EngineErrorCode | (string & {})` and is always
  present (never `undefined`), the SDK infers a canonical code from `status` or `category` when none
  is explicitly supplied. HTTP status codes are mapped to specific codes (e.g. `429` → `RATE_LIMITED`,
  `401` → `AUTH_REQUIRED`, `404` → `NOT_FOUND`, `409` → `CONFLICT`). Existing callers that supply
  custom string codes are backward compatible.
  Wire behavior: daemon error envelopes now always include a `code` field (`'UNKNOWN'` is the floor
  when no explicit code or inferrable status/category is available). Knowledge route 404-mapping:
  the bare `NOT_FOUND` code only maps to HTTP 404 when the error also carries `status: 404` (i.e.
  it originated from a real HTTP 404 response); domain-specific not-found codes
  (`KNOWLEDGE_ISSUE_NOT_FOUND`, `KNOWLEDGE_CANDIDATE_NOT_FOUND`, `KNOWLEDGE_JOB_NOT_FOUND`) always
  map to 404 regardless of status, as they are explicitly thrown by the service layer and are never
  auto-inferred.
- `SessionManager`: session/recovery files now include `schemaVersion` (currently `1`) in the JSONL
  meta line. Readers gate on version: legacy files without `schemaVersion` are accepted as
  version 0 (backward compatible), files with a newer unknown version are accepted with
  best-effort parsing and a log warning. `SessionMeta` exposes the parsed `schemaVersion? number`
  field. `CURRENT_SESSION_SCHEMA_VERSION` is exported for consumers.
- `ConfigManager`: added public `getConfigPath(): string` and
  `getProjectConfigPath(): string | undefined` accessors so consumers no longer need to cast
  through `as unknown` to reach the private path fields.
- `TtsConfig`: added `speed: number` field (playback speed multiplier, range 0.25–4.0;
  default `1.0`; required, always present with its default). Mirrors the existing `speed` field
  on `VoiceSynthesisRequest`. The config key `tts.speed` is now available in `ConfigKey`,
  `ConfigValue`, and `CONFIG_SCHEMA`. Values outside [0.25, 4.0] or non-finite values are rejected
  with `ConfigError` at `ConfigManager.set()` time.
- `MemoryRegistry.reviewQueue()` / `MemoryApi.reviewQueue()`: added optional `scope` parameter
  (`'session' | 'project' | 'team'`) to filter the review queue at the registry level before
  applying the `limit`. Fully backward compatible, existing calls with only `limit` are
  unaffected. The daemon HTTP route `GET /api/memory/review-queue` also accepts the new
  `?scope=session|project|team` query parameter. A `scope` value that is present but not one of
  the three valid enum members returns HTTP 400.

### Changed
- `@goodvibes/engine/transport-realtime` `createWebSocketConnector`: Reconnect is now **only**
  suppressed for genuine clean closes (`wasClean === true && code === 1000`). All other closes, including code 1005 (No Status Received, synthesized by runtimes for abnormal drops with no close
  frame), schedule a reconnect as per RFC 6455 §7.4.1. The connector transitions directly to
  `disconnected` only on deliberate clean server-side closes.

### Deprecated
- `RuntimeEventConnectorOptions.onReconnect(attempt, delayMs)`, use `onReconnectAttempt(info)`
  instead, which carries the same `attempt` and `delayMs` values plus `maxAttempts` and `reason`.
  The legacy `onReconnect` callback continues to fire alongside `onReconnectAttempt` for backward
  compatibility and will be removed in a future major release.

---

## [0.33.37] - 2026-06-05

### Added
- Added telephony surface schema coverage, adapter registration, bridge delivery
  metadata, and channel policy support so phone-call style delivery can be
  treated as a first-class channel surface.

---

## [0.33.35] - 2026-05-21

### Fixed
- Hid default-space GitHub navigation memory records whose title is
  `Navigation Menu`, including reviewed project memory records that were not
  linked back to their original source.
- Hid default-space `semantic-gap-repair` GitHub sources that only expose
  GitHub navigation chrome, preventing regular Knowledge/Wiki packet and ask
  surfaces from matching unrelated repair-source pages.
- Expanded Knowledge/Wiki scoping regressions to cover standalone navigation
  memory records and non-GoodVibes GitHub repair pages in default sources,
  nodes, projections, map, packet, and ask results.

---

## [0.33.34] - 2026-05-20

### Fixed
- Extended default Knowledge/Wiki contamination filtering to the root
  `github.com/mgd34msu/goodvibes` repository navigation page and source-derived
  memory nodes, preventing unscoped list, map, packet, projection, and ask
  surfaces from using root GoodVibes GitHub navigation debris as regular
  knowledge.

---

## [0.33.33] - 2026-05-20

### Fixed
- Rejected default-space GoodVibes repository navigation debris from regular
  Knowledge/Wiki scopes so unscoped `knowledge.ask` no longer answers
  GoodVibes Agent questions from unrelated plugin/TUI/desktop navigation pages
  or their stale semantic facts.
- Added regression coverage for default `What is GoodVibes Agent?` asks to
  return no results, no sources, no facts, no gaps, and confidence `0` when
  only default-space product navigation contaminants exist.

---

## [0.33.32] - 2026-05-20

### Fixed
- Fixed daemon startup normalization for embedded runtime services that are
  missing the isolated GoodVibes Agent knowledge service, preventing
  `/api/goodvibes-agent/knowledge/*` routes from wiring undefined
  `knowledgeService` handlers.
- Added regression coverage for Agent knowledge status, ask, and search routes
  backed by the isolated `knowledge-agent.sqlite` store.
- Hid legacy default-space GoodVibes Agent wiki records from regular
  Knowledge/Wiki lists, projections, packets, maps, and asks so Agent content
  only appears through the Agent-specific knowledge environment.

---

## [0.33.31] - 2026-05-20

### Added
- Added a scoped `@goodvibes/engine/platform/browser/agent` entrypoint whose
  Knowledge/Wiki calls route to an Agent-owned knowledge environment instead of
  the regular Knowledge/Wiki or Home Assistant Home Graph stores.
- Added a daemon-backed GoodVibes Agent knowledge store using
  `knowledge-agent.sqlite` and `/api/goodvibes-agent/knowledge/*` routes.

### Fixed
- Hardened default Knowledge/Wiki scoping so Home Assistant/Home Graph-derived
  sources, semantic gaps, answer-gap issues, orphan source-derived nodes, and
  extension-only repair artifacts do not leak into regular Knowledge/Wiki
  surfaces by default.
- Prevented unanchored default-space no-match answer gaps from being persisted
  and automatically web-repaired, keeping generic regular Knowledge/Wiki asks
  from creating extension contamination.
- Prevented generic extension documentation in the default space from receiving
  deterministic semantic enrichment.

---

## [0.33.30] - 2026-05-11

### Fixed
- Made JavaScript-family REPL execution inside QEMU use a guest runtime command
  instead of the host `process.execPath`. The SDK now defaults to `bun` for
  JavaScript, TypeScript, SQL, and GraphQL REPL snippets in QEMU and exposes
  `sandbox.replJavaScriptCommand` for guest-specific overrides such as
  `/home/goodvibes/.bun/bin/bun`.

---

## [0.33.29] - 2026-05-11

### Fixed
- Prevented retrospective documentation and setup-guide prompts from being
  classified as project execution simply because they are long or mention a
  workflow. Requests such as "list what you did", "summarize the workflow", and
  "write an instruction guide" now avoid `[Project mode]` priming unless they
  also ask for concrete implementation work.

---

## [0.33.28] - 2026-05-11

### Fixed
- Honored `behavior.autoCompactThreshold` as a percentage threshold for
  preflight and post-turn auto-compaction, while retaining the remaining-token
  safety buffer. Context warnings and compaction hooks now include effective
  token counts, threshold tokens, remaining tokens, safety-buffer tokens, and
  trigger reason.
- Made the `exec` tool accept command-level `working_dir` as a `cwd` alias and
  promote it to the required top-level working directory for single-command
  calls, matching common model-generated tool payloads.

---

## [0.33.27] - 2026-05-11

### Added
- Added SDK-owned runtime MCP config management so hosts can add, remove, and
  reload MCP servers without restarting the daemon. New daemon/operator routes
  expose effective config, runtime server status, connected tools, config
  reload, and project/global server upsert/remove.
- Added durable MCP config helpers for writable project/global GoodVibes MCP
  config files, including effective source metadata and project-over-global
  precedence.

### Fixed
- MCP runtime reload now reconnects only added/changed/removed servers and keeps
  configured-but-failed servers visible in runtime status so UI surfaces can
  repair bad config without losing the record.
- MCP config list responses redact environment values and expose env keys only.

---

## [0.33.26] - 2026-05-10

### Fixed
- Fixed WRFC `autoCommit` after passing review and gates. The SDK now commits
  direct workspace edits produced by live agents, uses a GoodVibes fallback git
  identity when a fresh machine has no local git user configured, and avoids
  staging `.goodvibes` internal runtime state.
- Fixed WRFC auto-commit candidate selection so reviewer/verifier branches are
  not merged as if they contained accepted implementation changes. Single-chain
  commits now prefer the accepted fixer when present, and compound chains commit
  the accepted sub-deliverable writer plus integrator outputs.
- Made missing legacy per-agent git worktree branches a non-fatal skip during
  auto-commit cleanup, matching the current direct-workspace agent execution
  model.

---

## [0.33.25] - 2026-05-10

### Added
- Added compound WRFC owner chains for multi-deliverable implementation work:
  the SDK now collapses related implementation batches into one durable owner,
  runs sub-deliverable engineer children concurrently, reviews and fixes each
  sub-deliverable only after its engineer output exists, and then runs an
  integrator child before final full-scope review.
- Added WRFC `orchestrator` and `integrator` roles/archetypes plus subtask
  metadata so hosts can render compound chains as one owner tree instead of
  sibling root agents.

### Fixed
- Preserved implementation scope and write/exec capability for compound WRFC
  subtasks when model-proposed child tasks try to narrow build work into
  design-only or no-write work.
- Kept compound subtask fixer loops scoped to the failing deliverable while
  preserving constraint continuity and feeding the latest fixed output into
  the integration phase.

---

## [0.33.24] - 2026-05-10

### Fixed
- Prevented companion chat and Home Assistant Assist conversation turns from
  failing with HTTP 500 when a model exhausts the tool-call round budget. The
  SDK now performs one tool-free finalization pass using the accumulated tool
  results and returns a normal assistant answer when possible.

---

## [0.33.23] - 2026-05-09

### Added
- Added SDK-owned WRFC scope-mutation diagnostics in collapsed agent
  `batch-spawn` results so callers can see when a model-proposed child task was
  not allowed to narrow the authoritative review scope.

### Fixed
- Preserved the original user request as `authoritativeTask` for root agent
  spawns and batch spawns emitted by the orchestrator, so WRFC owner chains
  review the user's requested deliverable instead of a model-invented child
  task.
- Prevented root WRFC role-fanout collapse from converting build/make/create
  requests into design-only or no-write scopes. Collapsed Engineer+Reviewer
  batches now use the authoritative original ask for the owner, engineer, and
  reviewer prompts.
- Ignored restrictive child `tools`/`restrictTools` settings that remove write
  or execution capability from implementation-like WRFC scopes, while still
  preserving those restrictions for explicitly no-write/read-only asks.
- Prevented direct root engineer spawns from silently narrowing an
  implementation request into design-only/no-write work when the orchestrator
  supplied the original user ask.

---

## [0.33.22] - 2026-05-09

### Changed
- Added an explicit WRFC owner-chain orchestration contract to agent tool
  results: authoritative WRFC spawns now return `authoritativeWrfcChain`,
  `continueRootSpawning: false`, `rootSpawnContinuation`, and
  `orchestrationStopSignal` so clients and orchestrators know the WRFC owner
  chain owns the deliverable.
- Injected explicit WRFC execution prompts into the live provider system prompt
  for user requests such as `WRFC review for ...`, so the model is instructed to
  start one WRFC owner chain instead of answering with a prose explanation.
- Recorded `wrfcRouteReason` when root reviewer/tester/verifier tasks are
  normalized into an engineer-owned WRFC chain.

### Fixed
- Suppressed the generic post-agent "continue spawning agents" nudge when the
  spawned result is an authoritative WRFC owner chain, including active-plan
  turns that would otherwise auto-spawn more root agents for the same
  deliverable.
- Prevented unconstrained WRFC fix loops from failing on fixer-invented
  `constraints` ids: fixer reports are canonicalized to the chain's
  authoritative constraint list before review, while non-empty constraint chains
  still surface missing or extra ids as continuity regressions.

---

## [0.33.21] - 2026-05-09

### Added
- Added a shared, durable project work-plan/task primitive under
  `projectPlanning.workPlan.*`, including project-scoped task CRUD, status
  transitions, ordering, completed-task clearing, snapshot counts, browser
  knowledge SDK helpers, and runtime task/snapshot events for TUI, WebUI, APK,
  daemon planning, and WRFC.
- Mirrored accepted project-planning state tasks into the shared work-plan store
  so plan items have one cross-surface task model instead of per-client local
  tracking.

### Changed
- Linked WRFC owner, engineer, reviewer, fixer, and verifier phases to shared
  work-plan tasks with chain/phase/agent correlation metadata, ordered task
  writes, and lifecycle status updates.
- Made WRFC owner/root lifecycle authoritative: premature owner completion or
  failure events are ignored and corrected while the chain is still active, and
  the owner remains visible/running until the full chain reaches a terminal
  passed, failed, or cancelled state.
- Added stable WRFC topology metadata to agent records, tool output, and runtime
  events/store state: `wrfcId`, `wrfcRole`, `wrfcPhaseOrder`, and
  `parentAgentId`.
- Normalized root reviewer/tester/verifier spawns into one WRFC owner chain
  instead of hard-failing, and normalized one-task `batch-spawn` requests
  through the single-agent spawn path.

### Fixed
- Prevented WRFC owner records from disappearing or being counted as terminal
  before review/fix/verify lifecycle children complete.
- Exposed enough WRFC metadata for clients to render owner/child hierarchy
  without inferring duplicate-looking engineer rows from task text.

---

## [0.33.20] - 2026-05-09

### Fixed
- Enforced WRFC topology at the SDK agent tool/runtime boundary by collapsing
  batch-spawn role decomposition such as engineer plus tester/reviewer/verifier
  into one WRFC owner chain instead of allowing sibling root role agents.
- Rejected direct disabled reviewer/tester/verifier root spawns so review,
  test, verification, and fix roles remain WRFC lifecycle children owned by
  the controller.
- Clarified the agent tool contract so `batch-spawn` is reserved for genuinely
  independent sidecar work, while same-deliverable role decomposition is routed
  through WRFC.

---

## [0.33.19] - 2026-05-08

### Fixed
- Made WRFC review prompts include the engineer's full reviewable output so
  no-write and non-file deliverable tasks can be reviewed directly instead of
  failing because no files exist.
- Tightened reviewer constraint-finding instructions with the exact JSON shape
  and normalized common evidence object/array shapes in the parser so usable
  findings are not silently dropped into repeated malformed-finding loops.

---

## [0.33.18] - 2026-05-08

### Added
- Added durable WRFC owner decisions for chain lifecycle, child spawning,
  review/fix transitions, gate outcomes, cancellation, failure, pass, and
  resume handling.
- Added optional WRFC child route selection so owners can choose provider,
  model, and reasoning effort per phase while defaulting to owner routing.
- Added basic WRFC chain resume hooks and a generic external WRFC adapter seam
  for companion or partner surfaces that need a translation layer.

### Changed
- Made WRFC review and fix prompts preserve the original request as the
  authoritative full-scope review target for every loop, including later fix
  rounds.
- Added lightweight worker self-check guidance instead of heavier phase
  contract retry machinery.

---

## [0.33.17] - 2026-05-08

### Fixed
- Split regular Knowledge/Wiki and Home Assistant Home Graph into separate
  runtime knowledge stores so `/api/knowledge/*` cannot expose Home Graph
  records through default views, `includeAllSpaces`, projections, packets, or
  repair-derived nodes.
- Routed Home Graph semantic repair through the Home Graph service and store,
  including the target Home Graph knowledge space on repair-source ingestion.

---

## [0.33.16] - 2026-05-07

### Fixed
- Hid orphan catalog-derived topic/domain/folder nodes from default
  Knowledge/Wiki views unless they are connected to visible base knowledge,
  preventing stale DisplaySpecifications-style repair tags from appearing in
  regular wiki nodes after reindex.
- Hid answer-gap issues whose only grounding is a refinement-only answer-gap
  node from default issues and projection targets, while still exposing them
  through `includeAllSpaces` diagnostics.

---

## [0.33.15] - 2026-05-07

### Fixed
- Made regular Knowledge/Wiki scoping edge-aware for derived nodes and issues,
  so stale topic/domain records connected to Home Assistant sources only by
  graph edges no longer appear in default nodes, issues, projections, packets,
  or maps.
- Hid ungrounded semantic answer-gap records from scoped default Knowledge/Wiki
  surfaces while preserving them for `includeAllSpaces` diagnostics and
  refinement state inspection.

---

## [0.33.14] - 2026-05-07

### Fixed
- Restored implicit `default` knowledge-space matching for base records without
  explicit space metadata, while keeping relationship-aware filtering for
  extension-linked records. This keeps reviewed project memory visible in the
  regular Knowledge/Wiki surface without reintroducing Home Assistant leaks.
- Wrote memory-derived graph nodes and topic tags with explicit `default`
  knowledge-space metadata during memory sync so future reindex runs produce
  unambiguous base knowledge records.

---

## [0.33.13] - 2026-05-07

### Fixed
- Tightened Knowledge/Wiki scoped issue, projection, packet, map, and item reads
  so stale answer-gap records marked `default` are hidden when their linked
  source or subject object belongs to an extension knowledge space.
- Inferred concrete non-default knowledge spaces for new answer gaps and
  source-linked records when their related source, subject, or linked object is
  already scoped, preventing future Home Assistant answer gaps from being
  written into base Knowledge/Wiki by mistake.

---

## [0.33.12] - 2026-05-07

### Fixed
- Tightened regular Knowledge/Wiki default scoping so unscoped derivative
  records are not treated as `default` knowledge. This prevents older
  Home Assistant/Home Graph semantic nodes, issues, projection targets, map
  entries, and packets from leaking through base knowledge routes.
- Namespaced source-derived compiled nodes and edges with the source knowledge
  space, so future domain, tag, folder, section, and structured entity records
  stay in the same space as the source that generated them.

---

## [0.33.11] - 2026-05-07

### Fixed
- Scoped regular Knowledge/Wiki reads to the base `default` knowledge space by
  default, so Home Assistant Home Graph records no longer appear through base
  knowledge sources, nodes, issues, search, map, packets, projections, status,
  item, extraction, or GraphQL routes unless callers explicitly request
  `knowledgeSpaceId` or `includeAllSpaces`.
- Returned scoped map facets and projection counts instead of deriving sidebar
  facets, backlink IDs, and wiki counts from the full cross-extension graph.

---

## [0.33.10] - 2026-05-07

### Added
- Added typed companion-chat message attachments. Browser clients can create
  artifacts through `sdk.artifacts.create(...)` from
  `@goodvibes/engine/platform/browser/knowledge`, then send them with
  `sdk.chat.messages.create(sessionId, { body, attachments: [...] })`.
- Persisted companion-chat attachments in message history and included them in
  per-session turn events so WebUI clients can render attachment state without
  local-only metadata.

### Fixed
- Resolved companion-chat attachments through the daemon artifact store before
  model turns. Small text artifacts are inlined into the provider prompt, image
  artifacts are forwarded as multimodal content parts, and unsupported files
  remain visible as durable artifact references instead of fake message
  metadata.

---

## [0.33.9] - 2026-05-07

### Added
- Added first-class companion-chat session listing and session route updates to
  `@goodvibes/engine/platform/browser/knowledge` via `sdk.chat.sessions.list()` and
  `sdk.chat.sessions.update(...)`.
- Added the typed `companion.chat.sessions.list` operator method and
  `GET /api/companion/chat/sessions` daemon route.

### Fixed
- Normalized OpenAI subscription-backed companion-chat model routing so both
  the catalog provider (`openai`) and runtime provider implementation
  (`openai-subscriber`) resolve `openai:*` registry keys safely.
- Returned the full stored companion-chat session from
  `companion.chat.sessions.create`, allowing browser clients to verify the
  persisted provider/model route immediately after create.

---

## [0.33.8] - 2026-05-07

### Added
- Added typed companion-chat browser helpers to
  `@goodvibes/engine/platform/browser/knowledge`, including scoped JSON methods for
  chat sessions/messages and an explicit SSE helper for per-session turn events.

### Fixed
- Aligned companion-chat operator contract outputs with the daemon route shapes
  so `sessions.get`, `sessions.update`, and `messages.list` no longer expose
  shared-session schemas.
- Preserved full provider/model routing metadata for `sessions.messages.create`
  `kind: "message"` conversation turns.

---

## [0.33.7] - 2026-05-07

### Fixed
- Reissued the scoped browser entrypoint release after npm published the
  `0.33.6` metadata for `@goodvibes/engine/transport-realtime` without a
  retrievable tarball. No source changes from `0.33.6`.

---

## [0.33.6] - 2026-05-07

### Added
- Added scoped browser SDK entrypoints for extension-specific browser apps:
  `@goodvibes/engine/platform/browser/knowledge` exposes the base knowledge/wiki
  browser surface without Home Assistant Home Graph route metadata, and
  `@goodvibes/engine/platform/browser/homeassistant` exposes the Home Assistant Home
  Graph browser surface without the base knowledge/wiki route table.
- Added regression coverage that scoped browser bundles reject out-of-scope
  operator methods and do not include unrelated route metadata.

### Fixed
- Fixed scoped browser SSE cleanup so a subscription removed before the stream
  connection resolves cannot leave an orphaned stream open.

---

## [0.33.5] - 2026-05-07

### Fixed
- Aligned the public typed operator method id union with the generated operator method id artifact so `OperatorTypedMethodId` accepts every public method, including `knowledge.ask` and `knowledge.refinement.tasks.list`.
- Added type-level coverage for browser/WebUI knowledge invokes so contract drift between `OPERATOR_METHOD_IDS` and `OperatorMethodInput/Output` fails before publish.

---

## [0.33.4] - 2026-05-05

### Fixed
- Aligned `remote.snapshot` with the strict operator contract by serializing distributed pair requests, peers, work, and audit records as arrays instead of leaking the internal summary-object shape.
- Normalized persisted shared-session records when loading the session broker store so existing project stores receive required current fields such as `kind`, `lastActivityAt`, and `pendingInputCount` instead of blocking daemon startup.

---

## [0.33.3] - 2026-05-05

### Fixed
- Aligned `GET /api/accounts` with the strict `accounts.snapshot` contract by returning the canonical provider account snapshot without channel account fields.
- Fixed `IntegrationHelperService.getAccountsSnapshot()` so provider records keep required `notes` and `routeRecords` fields instead of returning a lossy projection.
- Added daemon-route and integration-helper regressions for account snapshots matching the published contract shape.
- Aligned SSE/WebSocket runtime event envelope serialization with the public realtime transport schema by emitting `ts` instead of the stale `timestamp` field.
- Enforced the current shared-session response shape on daemon session routes so `sessions.messages.list` includes required fields such as `session.kind` and `session.lastActivityAt`.

---

## [0.33.2] - 2026-05-05

### Fixed
- Aligned the shared-session operator contract with the daemon route/runtime session record by adding required `kind` and `lastActivityAt` fields to generated `sessions.*` response schemas and client types.
- Added regression coverage for the `sessions.create` contract so the published operator schema accepts the same session payload returned by `POST /api/sessions`.

---

## [0.33.1] - 2026-05-05

### Fixed
- Hardened `PersistentStore` and `JsonFileStore` atomic writes against concurrent saves by giving each save a unique temporary file. This fixes a real automation-job persistence race observed in CI where one save could rename another save's shared `.tmp` file.
- Added regression coverage for concurrent `PersistentStore.persist()` and `JsonFileStore.save()` calls.
- Added Node 22 setup to the release validation job before Wrangler tests so the tag release path matches the main CI platform matrix environment.

---

## [0.33.0] - 2026-05-04

### Breaking
- Renamed platform error type aliases `ErrorCategory` → `PlatformErrorCategory` and `ErrorSource` → `PlatformErrorSource` in `@goodvibes/engine/platform/platform/types`. The platform-layer error hierarchy (`AppError`, `ProviderError`, etc.) is unchanged; only the type aliases were renamed to eliminate the public-surface name collision with the canonical `ErrorCategory` / `ErrorSource` from `@goodvibes/engine/errors`. Consumers importing these aliases via `@goodvibes/engine/platform/platform/types` must update their imports.

### Added
- Removed the `validateEvent` alias from the public event contracts; `validateKnownEvent` is now the single runtime event validator.
- Tagged `daemon-api` `ExecutionIntent` alias (`type ExecutionIntent = unknown`) with `/** @public */` to align with the existing `AutomationSurfaceKind` widening pattern. Eliminates an api-extractor `ae-incompatible-release-tags` warning at the daemon-api ↔ platform-runtime circular-dep boundary.
- Documented `SessionManager.#observer` non-emission policy: the field is intentionally retained but observer notification lives in the `createGoodVibesAuthClient` facade (`auth.ts`), which has full priorToken awareness for `anonymous→token` vs `token→token` transitions. Emitting from `SessionManager` would produce duplicate transitions.
- Added `assertSameOriginAbsoluteUrl` helper in `@goodvibes/engine/transport-http` and wired it into `requestJson` and `openServerSentEventStream` so absolute URLs that diverge from the transport's `baseUrl` origin are rejected with `ConfigurationError SDK_TRANSPORT_CROSS_ORIGIN` instead of silently receiving the bearer Authorization header.
- Added `requireAdmin` gates to all twelve state-changing handlers in `daemon-api/media-routes.ts` (voice TTS/STT/realtime, web search, artifact create, media analyze/transform/generate, multimodal analyze/packet/writeback).
- Extended `scripts/package-metadata-check.ts` to assert `engines.bun === "1.3.10"` and `engines.node === ">=22.0.0"` per workspace package, preventing future regressions where a package drops the engines pin.

### Fixed
- `docs/observability.md:9` no longer references a non-existent `sdk.observer` field; updated to instruct passing `observer` via `createGoodVibesPlatform({ ..., observer })` or subscribing via `sdk.realtime.viaSse()` / `sdk.realtime.viaWebSocket()`.
- `examples/README.md` env-var table now documents `GOODVIBES_USERNAME` / `GOODVIBES_PASSWORD` required by `auth-login-and-token-store.ts`.
- `bundle-budgets.README.md` now documents the aggregate `./events` budget entry separately from the per-domain exclusions, with a pointer to the `domains` array for human reference.
- `docs/secrets.md:6` standardized on `**Public subpath:**` wording to match `docs/security.md`.
- Standardized cross-link footer headings on `## Next Reads` across `docs/getting-started.md`, `docs/observability.md`, `docs/wrfc-constraint-propagation.md`, `docs/performance.md` (previously a mix of `## Next reads` and `## Related`).
- `docs/observability.md` activity-logger snippet now uses `homedir()` + `path.join` instead of a hardcoded Linux path.
- `docs/companion-app-patterns.md` now cross-references `docs/companion-message-routing.md` for the `kind: 'followup'` taxonomy.
- `docs/getting-started.md:128` `authToken` type description now mentions the `undefined` member and points to `client.ts` JSDoc as canonical.
- `docs/error-kinds.md` clarified the two `err.code` namespaces (HTTP route-body codes vs. typed-error-subclass codes).
- `docs/realtime-and-telemetry.md` now declares its scope vs. `docs/observability.md` to clarify the intentional content overlap.
- `packages/sdk/src/platform/runtime/observability.ts` now carries a header comment documenting why this barrel uses named re-exports only (no `export *`), in contrast to sibling runtime barrels.

### Migration
- **Platform error type rename**: if you import `ErrorCategory` or `ErrorSource` from `@goodvibes/engine/platform/platform/types` (or the deeper `platform/types/errors` path), rename to `PlatformErrorCategory` / `PlatformErrorSource`. The canonical `ErrorCategory` / `ErrorSource` from `@goodvibes/engine/errors` are the consumer-facing names and are unchanged.

---

## [0.30.5] - 2026-05-04

### Breaking
- none

### Added
- Closed docs and examples audit findings across `docs/`, `examples/`, `packages/sdk/src/client.ts`, and all package `package.json` files.
- Bumped all package versions to `0.30.5` to align CHANGELOG with source-of-truth.
- Fixed `docs/media-and-search.md`: removed non-existent `platform/media` subpath; corrected to `platform.media.*` namespace and `platform/multimodal` subpath.
- Fixed `packages/sdk/src/client.ts:48`: JSDoc example replaced broken `.then(events => ...)` form with correct synchronous `viaSse()` usage.
- Fixed `docs/security.md:226`: changed "Internal module" to "**Public subpath:**" for `platform/config`.
- Fixed five example quickstarts (`submit-turn`, `retry-and-reconnect`, `realtime-events`, `peer-http`, `operator-http`): replaced silent `?? null` authToken with explicit guard that throws when `GOODVIBES_TOKEN` is unset.
- Removed duplicate `> **Note:**` block from `docs/observability.md` after daemon-embedder gate was already present at section top.
- Updated `examples/peer-http-quickstart.mjs` clarification comment to reference `docs/public-surface.md` capability namespaces.
- Strengthened `examples/README.md` daemon-fetch-handler entry to describe the host callback boundaries explicitly.
- Added Route-Level Error Codes section to `docs/error-kinds.md` cataloguing `INVALID_KIND`, `PROVIDER_NOT_CONFIGURED`, `INVALID_REQUEST`, and other HTTP-route error codes.
- Removed lone JSDoc `@param` annotation from `examples/submit-turn-quickstart.mjs` for consistency with other `.mjs` examples.
- Added `(internal helper)` marker to `extractAuthToken` prose in `docs/auth.md`.
- Converted long companion-chat route list paragraph to a table in `docs/companion-message-routing.md`.

### Fixed
- none

### Migration
- none

---

## [0.30.4] - 2026-05-04

### Breaking
- none

### Added
- Closed docs and examples audit findings across `docs/`, `examples/`, `README.md`, `CHANGELOG.md`, `SECURITY.md`, and package READMEs.
- Corrected default daemon control-plane port from `3210` to `3421` across all quickstarts, docs, examples, and package READMEs.
- Fixed sealed-path imports: `docs/automation.md` (`platform/automation` → `platform`), `docs/security.md` (`platform/permissions` → `platform` namespace), `docs/media-and-search.md` (removed non-existent `platform/media` subpath), `packages/contracts/src/zod-schemas/README.md` (`zod-schemas` → `zod-schemas/index`).
- Corrected `docs/wrfc-constraint-propagation.md`: `ConstraintFinding` is not exported from the SDK root; corrected to reflect `platform` namespace access.
- Fixed broken doc anchor in `examples/expo-quickstart.tsx`: `#websocket-not-available` → `#websocket-implementation-is-required`.
- Updated `SECURITY.md` lodash override version from `4.17.21` to `4.18.1` to match the pinned override in `package.json`.
- Corrected `docs/architecture.md`: `platform/pairing` is a public subpath, not an internal module.
- Refactored `examples/auth-login-and-token-store.ts`: replaced unidiomatic IIFE-throw pattern with explicit guard block.
- Added session TTL and rate-limit defaults to `docs/defaults.md`.
- Clarified `docs/observability.md`: `LOG_FLUSH_INTERVAL_MS` and `LOG_BUFFER_MAX` are internal constants, not exported configurables; added daemon-embedder note before `configureActivityLogger` example; added `STREAM_DELTA` to turn events table; added wire-up status table caption.
- Disambiguated `docs/companion-app-patterns.md` `POST`/`PATCH` guidance for companion chat sessions.
- Added public-surface cross-reference note to `docs/runtime-orchestration.md`.
- Clarified `docs/troubleshooting.md`: SSE mobile reconnection issues described precisely; added Next Reads section.
- Clarified `docs/feature-flags.md` `killed` state description.
- Marked internal functions in `docs/auth.md` scope flow list; aligned `client-auth` phrasing.
- Added clarifying note to `docs/error-kinds.md` WRFC synthetic critical issues section.
- Added Next Reads sections to `docs/automation.md`, `docs/voice.md`, `docs/troubleshooting.md`.
- Clarified `examples/README.md` guidance for `daemon-fetch-handler-quickstart.ts` host callbacks.
- Added usage hint comment to `docs/getting-started.md` daemon embed snippet.
- Added `peer-http-quickstart.mjs` operator.snapshot clarification comment.
- Closed docs and examples audit findings across `docs/`, `examples/`, `README.md`, `CHANGELOG.md`, `CONTRIBUTING.md`, and `SECURITY.md`.
- Reconciled `docs/public-surface.md` platform table with actual `packages/sdk/package.json` exports map; added `./client-auth` and `./observer` entries.
- Corrected `docs/authentication.md`: `autoRefresh: false` → `autoRefresh: { autoRefresh: false }`, `AutoRefreshCoordinator` import path corrected to `./client-auth`.
- Corrected `docs/retries-and-reconnect.md`: removed non-existent `generateIdempotencyKey` import from `transport-http`.
- Corrected `docs/error-handling.md`: `OperatorApiClient`/`ControlSnapshot` replaced with `GoodVibesPlatform`/`OperatorMethodOutput<'control.snapshot'>`.
- Fixed `docs/daemon-embedding.md` route-group list to reflect actual exported dispatchers.
- Replaced internal source file paths in `docs/secrets.md`, `docs/auth.md`, `docs/runtime-orchestration.md`, `docs/channel-surfaces.md` with public API references.
- Updated `examples/daemon-fetch-handler-quickstart.ts` to use the generated operator contract.

### Fixed
- none

### Migration
- none

---

## [0.30.3] - 2026-05-03

### Breaking
- none

### Added
- Expanded public seams used by TUI tests and examples without restoring
  private/deep import paths: ACP connections, adapter helpers, automation
  scheduler snapshot import, hook runner helpers, runtime lifecycle helpers,
  transport helpers, provider classes, runtime snapshots, media understanding
  providers, and built-in tool factories are now exported from their platform
  seams.
- Added automation store snapshot import coverage through the automation API.
- Added a runtime lifecycle facade that routes plugin, MCP, task, and
  compaction transition helpers through the explicit `platform/runtime` seam
  while keeping the subsystem-specific modules typed for direct consumers.

### Fixed
- Restored package-export-valid access for TUI test and example imports that
  still depended on SDK-owned symbols after the v0.30 public seam cleanup.
- `buildOperatorContract()` now includes the current-auth alias path metadata
  advertised by the daemon, and the shared contract type/schema accepts it.
- Transport diagnostics expose structured negotiation failure fields for current
  diagnostics consumers.

### Migration
- Continue using explicit `@goodvibes/engine/platform/platform/...` public seams
  listed in the package export map. Private source paths remain unavailable.

---

## [0.30.2] - 2026-05-03

### Breaking
- none

### Added
- Expanded the public `platform/runtime` seam for host-owned TUI and daemon
  composition: shell path helpers, provider account snapshots, system-message
  policy, command shell service contracts, diagnostics panels, eval helpers,
  forensics, sandbox, worktree, remote runtime, session persistence, return
  context, settings sync, ecosystem catalog, provider health UI data, and
  runtime read models are now available through the aggregate runtime entry.
- Expanded exported platform seams with SDK-owned symbols needed by host
  runtimes. Consumers should import only exact subpaths listed in the package
  export map.

### Fixed
- Restored package-export-valid public access for the TUI's production SDK
  imports without adding private source-path aliases.
- Background provider discovery now accepts both current host hook names used
  by SDK-owned bootstrap code.
- Ecosystem catalog reviews and install receipts expose `compatibility`
  alongside `runtimeFit`, matching the marketplace UI contract.
- Companion pairing token helpers now support scoped host calls and expose
  stale operator-token pruning through the public pairing seam.

### Migration
- Keep using exact `@goodvibes/engine/platform/platform/...` seams from the package
  export map. Do not import private SDK source paths.

---

## [0.30.1] - 2026-05-03

### Breaking
- none

### Added
- Added deliberate public SDK seams for daemon host runtimes that need to
  compose GoodVibes platform services without importing private source paths.
- Added public runtime subpaths for event bus, feature flags, network helpers,
  runtime store, store domains, and store reducer helpers.
- Added public config subpaths and aggregate exports for secrets, secret
  references, service registry, provider subscriptions, helper model,
  OpenAI Codex auth, and tool LLM support.

### Fixed
- `platform/tools` now exports the SDK-owned `ToolRegistry`, `ProcessManager`,
  and `AgentManager` classes required by daemon/TUI runtime composition.
- `platform/providers` now exports `ProviderRegistry`, so host runtimes can
  wire provider catalog, routing, and model state through the public provider
  seam.
- Host-runtime composition moved to explicit platform subpaths instead of
  private source imports.

### Migration
- Replace private deep imports such as `config/manager`,
  `runtime/feature-flags`, `runtime/network`, `utils/logger`, and
  `daemon/server/http-listener` with corresponding explicit platform public
  seams.

---

## [0.30.0] - 2026-05-02

### Breaking
- The SDK source mirror system has been removed. Sibling packages such as
  `@goodvibes/engine/contracts`, `@goodvibes/engine/transport-http`,
  `@goodvibes/engine/peer-client`, and `@goodvibes/engine/operator-client` are now
  the source of truth and `@goodvibes/engine/platform` re-exports them through
  deliberate facade entrypoints.
- Arbitrary `@goodvibes/engine/platform/platform/*` wildcard imports are no longer
  public API. Use the explicit package exports documented for v0.30.0.

### Added
- `bun run contracts:check` replaces the old mirror-oriented `sync:check`
  command and checks generated contract artifacts only. It does not check or
  regenerate SDK mirror source because mirror source no longer exists.
- v0.30.0 documentation now describes the facade package, source-of-truth
  sub-packages, explicit exports, runtime surfaces, base knowledge refinement,
  generated pages, and Home Graph as an extension.
- CI now rejects ordinary skipped/todo tests and folds lint-style gates into
  the validation path.

### Fixed
- Deleted the stale `packages/transport-direct` workspace artifacts; the public
  SDK subpath now remains only as a facade over `transport-core`.
- Home Graph generated-page refresh now batches graph writes, skips missing
  extraction text explicitly, and indexes page source relationships before
  rendering device passports.
- WebSocket realtime errors now preserve close/error event fields and outbound
  queue overflow uses a typed transport error.
- Peer/operator clients share contract input merging, reject excess helper
  arguments, expose disposal hooks, and derive available Zod response schemas
  from contract schema exports.
- The HTTP contract response validator now checks common JSON Schema `format`
  constraints.
- Retryable HTTP status codes now use the canonical
  `@goodvibes/engine/errors` list everywhere, so SDK platform helpers,
  transport retry policy, and structured HTTP errors agree on 408, 429, 500,
  502, 503, and 504.
- CI no longer runs dead mirror deletion guards. The mirror-drift job is
  replaced with a contract-artifact check that matches the current
  source-of-truth architecture.
- Large semantic and Home Graph route tests were split into focused files with
  shared fixtures.

### Migration
- Remove any workflow or local command that calls `bun run sync:check`,
  `scripts/sync-check.ts`, `scripts/sync-sdk-internals.ts`, or
  `bun run sync --scope=...`; those tools were deleted or renamed with the
  mirror system.
- Replace old deep imports into SDK mirror or platform wildcard paths with
  explicit v0.30.0 exports.
