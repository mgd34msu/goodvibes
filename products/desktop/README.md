# GoodVibes Desktop (`products/desktop`)

Native Rust + GPUI (`gpui-ce 0.3.0`) desktop client for GoodVibes, connecting to the local `goodvibes-daemon` over the exact same HTTP/JSON operator RPC & Dual-Lane SSE contract as `products/webui`.

Architecture & design specification: [docs/design/goodvibes-desktop-rust-proposal.md](../../docs/design/goodvibes-desktop-rust-proposal.md).

## Workspace Crates

| Crate | Responsibility |
| --- | --- |
| `gv-theme` | Exact GoodVibes Dark / Light / High-Contrast WCAG AA token system & layout constants |
| `gv-protocol` | Typed operator RPC & SSE wire models + `DESKTOP_CONTRACT_METHODS` (verified against `operator-openapi.json`) |
| `gv-auth` | Daemon discovery (`detached-daemon.json`, `operator-tokens.json`, `GOODVIBES_DAEMON_URL/TOKEN`) + `Zeroize` `SecretToken` |
| `gv-client` | Async `reqwest` control-plane client with exact headers (`x-goodvibes-project`, `x-goodvibes-explicit-user-request`, `Idempotency-Key`) + bounded RFC 8895 SSE streaming (`Last-Event-ID`) |
| `gv-markdown` | Fixed-point VT500/CSI/OSC8 ANSI sanitizer, `safe_terminal_link`, streaming Markdown parser, calm syntax highlighter |
| `gv-diff` | Unified diff parser, inline `file:line` review comments → anchored steer prompt, local `git diff` & `git worktree` loaders |
| `gv-pty` | Native embedded PTY (`portable-pty` + `vte` state machine) with bounded scrollback and "Send output to agent" formatter |
| `gv-state` | UI-agnostic reactive state (sidebar auto-collapse geometry, hierarchical Fleet Process Tree, Chat/Diff/MCP/Library/Checkpoints/Rewind) |
| `gv-app` | GPUI desktop binary (`goodvibes-desktop`): keyboard text buffers, clipboard copy/paste, streaming Chat, Harness/Model/Fleet pickers, inline `AskCard` approvals, Fleet Cockpit, Diff Multibuffer + Rewind preview/confirm, Embedded Terminal, MCP Workbench, Library, Command Palette, Settings |

## Keyboard Shortcuts

- `Ctrl+K` / `Cmd+K` — Command Palette
- `Ctrl+B` / `Cmd+B` — Pin / unpin sidebar
- `Ctrl+Shift+T` / `Cmd+Shift+T` — Toggle Embedded PTY Terminal
- `Ctrl+C` / `Ctrl+V` — Copy / paste in active text input
- `Enter` / `Shift+Enter` — Send prompt / insert newline in Composer
- `Esc` — Close modal or return focus to Composer

## Daemon Connection & Environment

By default, `goodvibes-desktop` auto-discovers the local daemon from `~/.goodvibes/daemon/detached-daemon.json` and loads the local operator token from `~/.goodvibes/daemon/operator-tokens.json` (mode `0600`, loopback targets only).

- `GOODVIBES_DAEMON_URL` — Override the daemon base URL (defaults to discovered local endpoint or `http://127.0.0.1:3421`)
- `GOODVIBES_DAEMON_TOKEN` — Override the bearer operator token (required for non-loopback targets)
- `GOODVIBES_DAEMON_HOME` / `GOODVIBES_HOME` — Override the daemon state directory used for discovery
- `RUST_LOG` — Control tracing verbosity (e.g. `RUST_LOG=info`)

## Build & Test

```sh
# Run all unit, OpenAPI contract conformance, and loopback HTTP/SSE integration tests
cargo test --manifest-path products/desktop/Cargo.toml

# Strict Clippy lint check across all targets
cargo clippy --manifest-path products/desktop/Cargo.toml --all-targets -- -D warnings

# Optimized stripped release binary
cargo build --manifest-path products/desktop/Cargo.toml --release --bin goodvibes-desktop

# Launch desktop app against local goodvibes-daemon
cargo run --manifest-path products/desktop/Cargo.toml --bin goodvibes-desktop
```
