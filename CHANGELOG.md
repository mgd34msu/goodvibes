# Changelog

All notable changes to GoodVibes are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

For earlier GoodVibes v3 history (through `v3.11.1`), see the [`v3-archive`](https://github.com/mgd34msu/goodvibes/tree/v3-archive) branch.

---

## [4.0.0] - 2026-12-20

GoodVibes v4.0.0 is a ground-up architectural release built on **Bun 1.3.14**, **strict TypeScript** (zero `any`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`), **React**, and **Tauri v2 (Rust)**. It unifies the terminal app, Web UI, native Desktop shell, mobile PWA, background daemon, remote relay, and multi-machine Cluster Mesh on a single event-sourced SQLite kernel and layered platform spine.

### Added

- **Event-Sourced Local Control Plane (`apps/daemon`, `@goodvibes/kernel`)**:
  - Single WAL `bun:sqlite` `SessionEngine`, `EventSink`, `EffectWorker`, command receipts, and durable turn/session projections.
  - Cursor-resumable WebSocket RPC and delta streaming with automatic SSE fallback and wire-ID compaction.
  - Seamless local loopback browser auto-connect at `http://127.0.0.1:4878/` using a same-origin bootstrap token and OS peer-UID verification (falling back cleanly to bearer sign-in when unavailable).
  - User-level OS background service management (`goodvibes service install|start|stop|restart|status|check|print|uninstall` for `systemd --user` and `launchd`).
- **Unified Terminal Application & Scriptable CLI (`apps/cli`)**:
  - Borderless 2D cell-grid ANSI TUI compositor with mouse and Kitty keyboard support, syntax highlighting, inline images, on-demand multi-lane Work Tree inspection (`Alt+Up`), and 14 bundled themes plus `system`/`auto` palette probing.
  - Interactive two-column workspace modals (`/settings`, `/model`, `/providers`, `/drivers`, `/autonomy`, `/permissions`, `/diff`, `/context`, `/mcp`, `/modules`, `/sessions`, `/theme`, `/effort`, `/help`, and 14 live resource inspectors) backed by 70 declarative slash commands (`defineCommand`).
  - Rebindable keybindings (`~/.goodvibes/v4/keybindings.json`), `Ctrl+G` leader chords, Emacs kill-ring editing, inline sandboxed shell (`!cmd` / `!!cmd`), and `@file` mentions.
  - `--inline` scrolling REPL, `--accessible` screen-reader mode, `--standalone` ephemeral daemon mode, `--ssh <destination>` remote-only workspace attachment, and `/hosts` multi-host switching.
  - Headless `goodvibes run` (`--output text|json|stream-json`, `--schema`, `--timeout`, `--max-turns`, `--max-budget-usd`, `--answer-permissions`, durable intake journal recovery flags) and standardized exit codes (`0`, `1`, `2`, `3`, `124`, `130`).
- **Shared React Web UI & Native Tauri v2 Desktop App (`apps/web`, `apps/desktop`)**:
  - Single code-split React UI shared across browser, mobile PWA, and the thin Tauri v2 Rust desktop shell with 100% feature parity: Chat, Developer Cockpit (Fleet DAG, Diff Multibuffer, multi-tab xterm VT100 PTY, Live Preview), Work, Library, Personal, Automation, Places, Infra, Phone Node, and Settings.
  - Multi-Environment Connection Pool (`@goodvibes/client-runtime`) managing simultaneous connections across local, LAN, Tailscale, Cloudflare, SSH, and E2EE relay routes with 6-tier route selection and power-state awareness.
- **Unified `AgentDriver` Layer & Live Model Catalog (`packages/driver-*`)**:
  - 7 drivers behind one `AgentDriver` contract: GoodVibes Native (`native`), sandboxed external CLI harnesses (`claude-code`, `codex`, `opencode`, `muse`), bidirectional ACP JSON-RPC 2.0 (`acp` and `goodvibes acp`), and the Antigravity driver (`antigravity`, built and unit-tested against local stubs only; live/E2E execution paused pending Google ToS/AUP clarification).
  - 54 built-in native providers plus user-defined `~/.goodvibes/v4/providers.json`, live `models.dev` sync, parallel `/models` discovery, local loopback runtime detection (Ollama, LM Studio, llama.cpp, vLLM, SGLang), and automatic same-tier `multi/<slug>` failover pools.
  - Subscription OAuth sign-in for OpenAI ChatGPT / Codex (PKCE S256 with dual-stack loopback callback), GitHub Copilot (Device Flow), and Claude Code.
  - Resilient streaming across all 4 native wire protocols (`openai`, `openai-responses`, `anthropic`, `google`), prompt caching, multi-strategy compaction with snapshot restore, and parallel tool execution.
- **6-Stop Autonomy Slider & Model-Agnostic System One / Jev (`@goodvibes/judgment`, `@goodvibes/policy`)**:
  - Live 6-stop Autonomy Slider (`off`, `low`, `medium`, `high`, `max`, `yolo`) mapped onto 5 permission modes (`plan`, `ask`, `jev-decides`, `just-vibes`, `yolo`).
  - 22 security gate batteries and 90 total System One decision batteries with ordered provider failover, calibration support (`bun scripts/calibrate.ts`), and fail-safe model-free fallback to `ask`.
  - Managed enterprise/operator policy overlays, durable SQLite permission rules, and persistent `session_exposure` taint tracking across restarts, forks, and child subagents.
- **35 Opt-In Modules, MCP Ecosystem & Sandboxed Plugins (`modules/`, `@goodvibes/plugin-sdk`, `@goodvibes/tools-core`)**:
  - 35 lazily loaded, live-toggleable `defineModule(...)` extensions covering forges (GitLab, Forgejo alongside built-in GitHub), issue trackers (Linear, Jira), CI watch, verifiable contracts, memory, knowledge graphs, skills, hooks, templates, bookmarks, owner profile, schedules, workflows, watchers, triggers, headless browser, calendar, email, chat channels, check-ins, occasions, voice, Home Assistant, tokenized payments, remote access, Cloudflare Zero Trust, Tailscale, peer links, Cluster Mesh, power management, and 1Password.
  - Full MCP client and stdio server (`goodvibes mcp serve`) supporting stdio/HTTP/SSE transports, `.mcp.json` import, SHA-256 tool schema digest pinning (`goodvibes mcp repin`), OAuth 2.1 (RFC 9728 PRM, RFC 8414, PKCE S256, RFC 7591 DCR, rotating refresh tokens), and strict `elicitation/create` validation.
  - Capability-gated plugin and bundle system (`goodvibes plugin init|validate|sign|verify|trust|bundles|status|reload|panel`, `/panels`, `/reload`) with Ed25519 manifest/code-digest signing, SHA-256 pinned USTAR bundles, content-bound trust tiers (`untrusted`, `limited`, `trusted`), and QuickJS-WASM isolation.
- **Remote Access, Multi-Host & Cluster Mesh (`@goodvibes/relay-protocol`, `mod-remote-access`, `mod-cloudflare`, `mod-tailscale`, `mod-peer-links`, `mod-cluster`)**:
  - Zero-knowledge E2EE remote relay (`goodvibes relay serve`) using a Noise-NK-shaped handshake (`P-256` and `X25519`), `aes-256-gcm` / `chacha20-poly1305` AEAD, counter- and transcript-bound AAD, and deterministic SAS verification codes.
  - Scoped single-use QR device pairing (`goodvibes pair`), durable Phone Node command dispatch (`PhoneCommandStore` + `PhoneNodeView`), and WebAuthn passkey step-up authentication (`ES256`, `EdDSA`, `RS256`) with monotonic `signCount` clone detection.
  - Cloudflare Zero Trust control plane (`cloudflared` tunnel management, Access JWT `RS256`/`ES256` verification with JWKS caching, and redirect-safe service token headers), Tailscale integration, Peer Links with monotonic permission ceilings, and Cluster Mesh with group cryptography, leader election, CRDT authority replication, fencing, and capability-based job routing.
- **Isolated v4 State & Read-Only v3 Migration (`@goodvibes/import-v3`)**:
  - Versioned runtime state under `~/.goodvibes/v4/` (`~/.goodvibes/next/` reserved exclusively for unreleased development branches).
  - Strictly read-only, idempotent `goodvibes import-v3` covering 16 v3 store categories, with explicit `--archive-v3` opt-in to organize loose legacy `~/.goodvibes/*` files into `~/.goodvibes/v3/`.

### Changed

- Replaced the legacy v3 monolith with 25 layered workspace packages (`packages/`), 35 opt-in modules (`modules/`), and 4 unified applications (`apps/`) enforced by 12 automated CI validation gates (`bun run validate`).
- Unified CLI and agent workflows under the single `goodvibes` binary (`goodvibes --agent` opens the Fleet cockpit pane; `goodvibes-agent` remains as a compatibility shim).
- Persisted `model.default`, `drivers.default`, `autonomy.level`, and `model.reasoningEffort` directly in SQLite so new sessions across TUI, Web UI, Desktop, and headless CLI inherit defaults automatically without CLI per-run flags overwriting them.
- Moved encrypted secrets storage to isolated `~/.goodvibes/v4/secrets.enc`; v3 `secrets.enc` files are never auto-decrypted during migration.

### Security & Hardening

- **Bounded Shell AST Walker & `ProductReachProbe` (`@goodvibes/policy`)**: Parses shell commands through a bounded AST tokenizer/walker unwrapping nested wrappers (`sudo`, `env`, `sh -c`, `bash -c`, `eval`, `xargs`, `find -exec`, `parallel`, `nohup`, `nice`, `time`, `exec`), tracking variable assignments, redirects, and directory changes to enforce `never-run` hard-deny rails (even in `yolo` mode) and protect GoodVibes homes and credentials.
- **OS Process Containment (`@goodvibes/sandbox`)**: Routes shell commands, CLI harnesses, and stdio MCP servers through `runContained` / `wrapContainedCommand` using Linux `bubblewrap` (`--unshare-pid/ipc/uts`, `--new-session`, `--die-with-parent`, read-only system mounts, sensitive `$HOME` overlays) with Linux Landlock fallback and macOS Seatbelt `(deny default)` profiles, stripped dynamic-linker/secret environments, and canonical SSRF + DNS-rebinding protection (`ssrf.ts`).
- **Streaming Secret Scrubber & 3-Tier Redaction (`@goodvibes/redaction`)**: Added `StreamingSecretScrubber` (Aho-Corasick exact secret matching with bounded lookahead holdback and ANSI escape awareness) alongside 3-tier redaction (`local`, `export`, `telemetry`) and Luhn+IIN payment card masking across tool outputs, SSE/WebSocket streams, PTY output, and support bundles.
- **Write-Only Encrypted Vault & OS Keychain Custody (`@goodvibes/secrets`)**: AES-256-GCM v2 envelopes with per-entry AAD (`['goodvibes.secrets.v1', key]`) and outer envelope AAD (`goodvibes.secrets.v2`), OS keychain master-key custody (macOS Keychain, Linux Secret Service, Windows DPAPI) with secure keyfile wipe on migration, cross-process SQLite locking, write-only RPC surface (secrets are never returned in plaintext over RPC), and 127 scope-classified credential keys (`credential-scope:check`).
- **Git Execution Hardening (`@goodvibes/vcs-git`)**: Runs Git with hooks, `fsmonitor`, external diff/merge tools, credential helpers, SSH/remote protocols, submodule recursion, and symlink escapes disabled, plus bounded config/index inspection.
- **Per-Principal Daemon Isolation (`apps/daemon`)**: Enforces strict principal scoping across owner, paired device, restricted device, peer-link, and session-scoped tokens across HTTP, WebSocket, SSE, and RPC dispatch, with constant-time token checks, `Origin` validation, and WebAuthn step-up enforcement on high-privilege RPCs.
- **QuickJS-WASM Plugin Isolation (`@goodvibes/tools-core`)**: Runs `untrusted` and `limited` plugins inside QuickJS-WASM with zero host globals, transitive relative-only import validation, 64 MiB heap / 256 KiB stack / 10 s execution caps, and deny-by-default capability enforcement.
