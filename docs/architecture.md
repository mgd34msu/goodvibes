# GoodVibes Next (v4) Architecture

GoodVibes v4 consolidates the v3 platform into one clean modular architecture:

1. **Unified Event-Sourced Kernel (`packages/kernel`)**:
   - Single WAL `bun:sqlite` `EventSink` committing events, materialized projections, idempotency receipts, and outbox effects atomically.
   - Server-owned turn settlement (`SessionEngine`) with durable crash recovery, visible queued follow-ups, mid-turn steering, session fork/rewind, and search.
2. **One Wire Protocol (`packages/contracts`, `packages/client-runtime`)**:
   - Single WebSocket RPC + cursor-resumable delta-projection stream shared by WebUI, Tauri Desktop, and CLI/TUI.
3. **Unified `AgentDriver` Contract (`packages/driver-core`)**:
   - `driver-native` (50 built-in providers, default for unmapped providers) shares one interface with all 6 external CLI harnesses (`driver-claude-code`, `driver-codex`, `driver-opencode`, `driver-muse`, `driver-acp`, `driver-antigravity`).
   - Concurrent per-provider routing lets users run OpenAI, Claude, Meta, and Gemini subscriptions side by side while blocking cross-vendor account-ban routing.
4. **Thin Tauri Desktop Shell (`apps/desktop`) + Shared React WebUI (`apps/web`)**:
   - 100% Web/Desktop feature parity across Chat, Work, Library, Personal, Places, Developer Cockpit (Fleet, Diff Multibuffer, Multi-tab PTY, Live Preview), Settings, and `Ctrl+K` Command Palette.
5. **Opt-In Modular Ecosystem (`modules/`)**:
   - 35+ built-in opt-in modules registered lazily via `defineModule(...)` with live enable/disable toggles (`modules.setEnabled`), plus out-of-process MCP servers over stdio & HTTP with SHA-256 tool digest pinning.
