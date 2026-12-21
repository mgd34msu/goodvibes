# Opt-In Modules, MCP & Sandboxed Plugins

GoodVibes v4.1.0 keeps its core spine small and fast by packaging **37 opt-in modules** under `modules/`, registered lazily via `defineModule(...)` on the canonical `ModuleContext` ABI and toggleable live (`modules.setEnabled`, `/modules`, or `goodvibes modules`), alongside full MCP client/server/gateway support and a capability-controlled plugin system.

---

## All 37 Opt-In Modules

### Coding, Forges, Trackers & Operations (11)

| Module | Package | Capabilities |
| --- | --- | --- |
| `forge-gitlab` | `@goodvibes/forge-gitlab` | GitLab projects, issues, merge requests, pipelines |
| `forge-forgejo` | `@goodvibes/forge-forgejo` | Forgejo / Gitea repositories, issues, pull requests |
| `forge-azure-devops` | `@goodvibes/forge-azure-devops` | Azure DevOps repositories, work items, pull requests, pipelines |
| `forge-bitbucket` | `@goodvibes/forge-bitbucket` | Bitbucket repositories, issues, pull requests, pipelines |
| `tracker-linear` | `@goodvibes/tracker-linear` | Linear teams, cycles, issues, state updates |
| `tracker-jira` | `@goodvibes/tracker-jira` | Jira projects, JQL search, issue transitions |
| `mod-ci-watch` | `@goodvibes/mod-ci-watch` | Continuous CI workflow & check monitoring |
| `mod-contracts` | `@goodvibes/mod-contracts` | Verifiable task contracts & acceptance checks |
| `mod-hooks` | `@goodvibes/mod-hooks` | Lifecycle hooks (`pre-session`, pre/post tool, custom actions) |
| `mod-observe` | `@goodvibes/mod-observe` | Telemetry, spans, metrics, and cost observability (tier-3 redacted) |
| `mod-ssh` | `@goodvibes/mod-ssh` | Remote SSH hosts, remote tool execution, and `--ssh` workspaces |

### Memory, Knowledge & Reuse (6)

| Module | Package | Capabilities |
| --- | --- | --- |
| `mod-memory` | `@goodvibes/mod-memory` | Persistent cross-session memories with provenance & taint gating |
| `mod-knowledge` | `@goodvibes/mod-knowledge` | Structured knowledge graphs, wiki notes, and semantic retrieval |
| `mod-skills` | `@goodvibes/mod-skills` | Workspace & user `SKILL.md` discovery and invocation |
| `mod-templates` | `@goodvibes/mod-templates` | Reusable parameterized prompt templates (global and per-project) |
| `mod-bookmarks` | `@goodvibes/mod-bookmarks` | Saved transcript blocks and redacted snippet bookmarks |
| `mod-owner-profile` | `@goodvibes/mod-owner-profile` | Owner preferences & profile context (stripped on `export` redaction) |

### Automation, Browser & Scheduling (5)

| Module | Package | Capabilities |
| --- | --- | --- |
| `mod-schedules` | `@goodvibes/mod-schedules` | Cron & one-shot scheduled autonomous jobs |
| `mod-workflows` | `@goodvibes/mod-workflows` | Multi-step DAG workflows and repeatable routines |
| `mod-watchers` | `@goodvibes/mod-watchers` | Filesystem and state watchers |
| `mod-triggers` | `@goodvibes/mod-triggers` | Event-driven automation triggers |
| `mod-browser` | `@goodvibes/mod-browser` | Sandboxed headless/CDP browser automation with SSRF & exposure guards |

### Personal Operations, Channels & Smart Home (8)

| Module | Package | Capabilities |
| --- | --- | --- |
| `mod-calendar` | `@goodvibes/mod-calendar` | CalDAV / local calendar events and scheduling |
| `mod-email` | `@goodvibes/mod-email` | IMAP/SMTP email reading & drafting (marks sessions externally exposed) |
| `mod-channels` | `@goodvibes/mod-channels` | External messaging channel connectors & routing profiles (Telegram, Slack, Discord, Signal, WhatsApp, Matrix) |
| `mod-checkins` | `@goodvibes/mod-checkins` | Scheduled proactive check-ins governed by PolicyGate |
| `mod-occasions` | `@goodvibes/mod-occasions` | Important dates, reminders, and recurring occasions |
| `mod-voice` | `@goodvibes/mod-voice` | Speech-to-text / text-to-speech voice pipelines |
| `mod-homeassistant` | `@goodvibes/mod-homeassistant` | Home Assistant entity inspection and service calls |
| `mod-payments` | `@goodvibes/mod-payments` | Tokenized-only payment workflows (never stores raw PAN/CVV) |

### Networking, Remote, Cluster, Power & Secrets (7)

| Module | Package | Capabilities |
| --- | --- | --- |
| `mod-remote-access` | `@goodvibes/mod-remote-access` | Zero-knowledge E2EE Noise-NK remote relay, QR pairing, and WebAuthn step-up |
| `mod-cloudflare` | `@goodvibes/mod-cloudflare` | Cloudflare Zero Trust Access & `cloudflared` tunnel control plane |
| `mod-tailscale` | `@goodvibes/mod-tailscale` | Tailscale status, peer discovery, and Serve integration |
| `mod-peer-links` | `@goodvibes/mod-peer-links` | Scoped peer-to-peer daemon links with monotonic permission ceilings |
| `mod-cluster` | `@goodvibes/mod-cluster` | Multi-machine daemon mesh, group crypto, leader election, CRDT authority replication, and capability job dispatch |
| `mod-power` | `@goodvibes/mod-power` | OS sleep inhibition and battery/AC awareness |
| `secrets-1password` | `@goodvibes/secrets-1password` | 1Password CLI (`op`) external secret reference resolver (`op://`) |

---

## Model Context Protocol (MCP)

GoodVibes acts as both an **MCP client** (consuming external tool servers) and an **MCP server** (exposing GoodVibes tools over stdio).

### Consuming External MCP Servers

Manage servers interactively in `/mcp` or via the CLI (`goodvibes mcp list|import|remove|repin|oauth`):

- **Transports**: Out-of-process `stdio` (wrapped through `wrapContainedCommand` OS sandboxing), `http` (Streamable HTTP), and `sse`.
- **OAuth 2.1**: Full RFC 9728 Protected Resource Metadata (PRM) discovery, RFC 8414 / OIDC Authorization Server discovery, CIMD validation, PKCE S256, RFC 7591 Dynamic Client Registration (DCR), RFC 8707/9207 token exchange, and single-flight file-locked rotating refresh-token renewal (`goodvibes mcp oauth <server>`). All OAuth endpoints enforce canonical SSRF checks and store tokens under scoped daemon vault keys (`GOODVIBES_MCP_OAUTH_<NAME>`).
- **`.mcp.json` Import**: Press `Ctrl+O` in `/mcp` or run `goodvibes mcp import` to load project `.mcp.json` definitions.
- **SHA-256 Tool Schema Digest Pinning (`McpToolPinStore`)**: Pins discovered tool definitions by SHA-256 digest to detect silent rug-pull schema mutations on reconnect. Explicitly review and re-approve changed schemas with `goodvibes mcp repin <server>`.
- **MCP Elicitation (`elicitation/create`)**: Enforces strict JSON-Schema validation over requested fields (`string`, `number`, `integer`, `boolean`, `array` with bounded formats) and resolves prompts through a 3-tier autonomous/owner/decline policy gate (`mcp-elicitation:<server>`), isolated from remote `mcp:<server>:<tool>` rules.
- **PolicyGate Enforcement**: Every MCP tool call passes through the same Autonomy Slider, System One / Jev decision gate, and exposure taint tracking as built-in tools.

### Running GoodVibes as an MCP Server

```sh
goodvibes mcp serve [--mode <mode> | --autonomy <level>] [--cwd <dir>]
```

---

## Skills, Hooks & Sandboxed Plugins

- **Skills (`SKILL.md`)**: Place reusable instructions in workspace or user skill directories and discover/read them via `/skills` or `goodvibes skills`.
- **Hooks**: Configure lifecycle hooks (`pre-session`, pre/post tool execution) via `/hooks` or `goodvibes hooks`.
- **Plugins & Capability Bundles (`@goodvibes/plugin-sdk`, `packages/tools-core/src/plugins/`)**:
  - **Deny-by-Default Capabilities & Content-Bound Trust Tiers**: Plugins declare capabilities across safe (`register.panel`, `filesystem.read`), limited (`register.command`, `register.tool`, `register.provider`, `register.hook`, `register.gateway`, `register.channel`), and high-risk (`filesystem.write`, `network.outbound`, `shell.exec`, `events:read`) sets. Trust grants (`untrusted`, `limited`, `trusted`) are bound to plugin content digests in `plugin-trust.json` so modifying code invalidates prior elevation.
  - **QuickJS-WASM Isolation & Triple-Parser Macro Blocking**: `untrusted` and `limited` plugins execute inside a QuickJS-WASM sandbox (`sandbox-worker.ts`) with the virtual `@goodvibes/plugin-sdk`, **zero host `process`, `Bun`, `fs`, `child_process`, `fetch`, or `require` globals**, triple-parser import-macro blocking (`TypeScript` AST + `Bun.Transpiler.scanImports` + `@ast-grep/napi`), transitive relative-only import validation confined strictly inside the plugin directory, confined `goodvibes plugin build`, a **64 MiB** heap cap, **256 KiB** stack cap, **10 s** per-invocation interrupt deadline, and rate-limited host bridges.
  - **Signed & SHA-256 Pinned Bundles**: Package plugins, skills, hook packs, or policy packs as USTAR bundles with mandatory `--sha256` pinning (`MAX_BUNDLE_BYTES = 64 MiB`, symlink/path-traversal refusal) and Ed25519 manifest + code-digest signing and verification:
    ```sh
    goodvibes plugin init --id my-plugin --kind plugin
    goodvibes plugin validate --manifest ./my-plugin/manifest.json
    goodvibes plugin sign --dir ./my-plugin --key ./ed25519.pem
    goodvibes plugin verify --dir ./my-plugin --pubkey ./ed25519.pub.pem --require-code-digests
    goodvibes plugin bundles install <ref> --sha256 <sha256-hex> [--yes]
    goodvibes plugin trust my-plugin limited --dir ./my-plugin
    goodvibes plugin reload
    ```
  - **Live Reload & Panels**: Reload plugins on the fly with `goodvibes plugin reload` or `/reload`, and inspect or trigger plugin UI panels with `goodvibes plugin panel [<panelId> [actionId]]` or `/panels`.
