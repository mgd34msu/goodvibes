# Opt-In Modules, MCP & Extensibility

GoodVibes v4 keeps its core spine small and fast by packaging **35 opt-in modules** under `modules/`, registered lazily via `defineModule(...)` and toggleable live (`modules.setEnabled` / `/modules`).

---

## All 35 Opt-In Modules

### Coding, Forges, Trackers & Operations

| Module | Package | Capabilities |
| --- | --- | --- |
| `forge-gitlab` | `@goodvibes/forge-gitlab` | GitLab projects, issues, merge requests, pipelines |
| `forge-forgejo` | `@goodvibes/forge-forgejo` | Forgejo / Gitea repositories, issues, pull requests |
| `tracker-linear` | `@goodvibes/tracker-linear` | Linear teams, cycles, issues, state updates |
| `tracker-jira` | `@goodvibes/tracker-jira` | Jira projects, JQL search, issue transitions |
| `mod-ci-watch` | `@goodvibes/mod-ci-watch` | Continuous CI workflow & check monitoring |
| `mod-contracts` | `@goodvibes/mod-contracts` | Verifiable task contracts & acceptance checks |
| `mod-hooks` | `@goodvibes/mod-hooks` | Lifecycle hooks (`pre-session`, pre/post tool, custom actions) |
| `mod-observe` | `@goodvibes/mod-observe` | Telemetry, spans, metrics, and cost observability (tier-3 redacted) |
| `mod-ssh` | `@goodvibes/mod-ssh` | Remote SSH hosts, remote tool execution, and `--ssh` workspaces |

### Memory, Knowledge & Reuse

| Module | Package | Capabilities |
| --- | --- | --- |
| `mod-memory` | `@goodvibes/mod-memory` | Persistent cross-session memories with provenance & taint gating |
| `mod-knowledge` | `@goodvibes/mod-knowledge` | Structured knowledge graphs, wiki notes, and semantic retrieval |
| `mod-skills` | `@goodvibes/mod-skills` | Workspace & user `SKILL.md` discovery and invocation |
| `mod-templates` | `@goodvibes/mod-templates` | Reusable parameterized prompt templates |
| `mod-bookmarks` | `@goodvibes/mod-bookmarks` | Saved transcript blocks and redacted snippet bookmarks |
| `mod-owner-profile` | `@goodvibes/mod-owner-profile` | Owner preferences & profile context (stripped on `export` redaction) |

### Automation, Browser & Scheduling

| Module | Package | Capabilities |
| --- | --- | --- |
| `mod-schedules` | `@goodvibes/mod-schedules` | Cron & one-shot scheduled autonomous jobs |
| `mod-workflows` | `@goodvibes/mod-workflows` | Multi-step repeatable workflows and routines |
| `mod-watchers` | `@goodvibes/mod-watchers` | Filesystem and state watchers |
| `mod-triggers` | `@goodvibes/mod-triggers` | Event-driven automation triggers |
| `mod-browser` | `@goodvibes/mod-browser` | Sandboxed headless/CDP browser automation with SSRF & exposure guards |

### Personal Operations, Channels & Smart Home

| Module | Package | Capabilities |
| --- | --- | --- |
| `mod-calendar` | `@goodvibes/mod-calendar` | CalDAV / local calendar events and scheduling |
| `mod-email` | `@goodvibes/mod-email` | IMAP/SMTP email reading & drafting (marks sessions externally exposed) |
| `mod-channels` | `@goodvibes/mod-channels` | External messaging channel connectors & routing profiles |
| `mod-checkins` | `@goodvibes/mod-checkins` | Scheduled proactive check-ins governed by PolicyGate |
| `mod-occasions` | `@goodvibes/mod-occasions` | Important dates, reminders, and recurring occasions |
| `mod-voice` | `@goodvibes/mod-voice` | Speech-to-text / text-to-speech voice pipelines |
| `mod-homeassistant` | `@goodvibes/mod-homeassistant` | Home Assistant entity inspection and service calls |
| `mod-payments` | `@goodvibes/mod-payments` | Tokenized-only payment workflows (never stores raw PAN/CVV) |

### Networking, Remote, Cluster, Power & Secrets

| Module | Package | Capabilities |
| --- | --- | --- |
| `mod-remote-access` | `@goodvibes/mod-remote-access` | E2EE remote relay client/server and device handoff |
| `mod-cloudflare` | `@goodvibes/mod-cloudflare` | Cloudflare Tunnel management and hostname binding |
| `mod-tailscale` | `@goodvibes/mod-tailscale` | Tailscale status, peer discovery, and Serve integration |
| `mod-peer-links` | `@goodvibes/mod-peer-links` | Scoped peer-to-peer daemon links with permission ceilings |
| `mod-cluster` | `@goodvibes/mod-cluster` | Multi-machine daemon mesh and distributed job dispatch |
| `mod-power` | `@goodvibes/mod-power` | OS sleep inhibition and battery/AC awareness |
| `secrets-1password` | `@goodvibes/secrets-1password` | 1Password CLI (`op`) secret provider integration |

---

## Model Context Protocol (MCP)

GoodVibes acts as both an **MCP client** (consuming external tool servers) and an **MCP server** (exposing GoodVibes tools over stdio).

### Consuming External MCP Servers

Manage servers interactively in `/mcp` or via the CLI (`goodvibes mcp list|import|remove`):

- **Transports**: Out-of-process `stdio` (wrapped through `wrapContainedCommand` OS sandboxing), `http` (Streamable HTTP), and `sse`.
- **OAuth 2.0**: Automatic OAuth metadata discovery and Dynamic Client Registration (DCR) for remote HTTP/SSE MCP servers.
- **`.mcp.json` Import**: Press `Ctrl+O` in `/mcp` or run `goodvibes mcp import` to load project `.mcp.json` definitions.
- **SHA-256 Tool Digest Pinning (`McpToolPinStore`)**: Pins discovered tool schemas by SHA-256 hash to detect silent rug-pull schema mutations on reconnect.
- **PolicyGate Enforcement**: Every MCP tool call passes through the same Autonomy Slider, System One / Jev decision gate, and exposure taint tracking as built-in tools.

### Running GoodVibes as an MCP Server

```sh
goodvibes mcp serve [--autonomy <level>] [--cwd <dir>]
```

---

## Skills, Hooks & Plugins

- **Skills (`SKILL.md`)**: Place reusable instructions in workspace or user skill directories and inspect/read them via `/skills` or `goodvibes skills`.
- **Hooks**: Configure lifecycle hooks (`pre-session`, pre/post tool execution) via `/hooks` or `goodvibes hooks`.
- **Plugins & Bundles**: Scaffold, install, inspect, and trust-gate local plugins with `goodvibes plugin`, `goodvibes bundles`, and `goodvibes trust`.
