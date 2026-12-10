# Future Feature Ideas

Tracked backlog of candidate improvements for future cycles.

## Over-the-Wire (OTW) Byte Reduction

Reduce bandwidth, tail latency, and mobile/relay data usage across all GoodVibes transports:

1. **Daemon HTTP response compression (`zstd` / `br` / `gzip`)**
   - Negotiate `Accept-Encoding` on daemon JSON RPC responses above a small threshold (e.g., 1 KiB), skipping SSE streams and already-compressed media.
   - Add `ETag` / `If-None-Match` (`304 Not Modified`) support for pollable snapshot/list routes (sessions, fleet, diff, config, memory, knowledge, MCP).
2. **WebUI static asset compression**
   - Serve precompressed `.br` / `.gz` sidecars (or on-the-fly compression) and `ETag` / `304` validation in `packages/engine/platform/src/platform/daemon/http/webui-serving.ts`.
3. **Rust Desktop client compression & scoped polling**
   - Enable `gzip`, `brotli`, and `zstd` features on `reqwest` in `products/desktop/Cargo.toml`.
   - Scope `poll_extended` in `products/desktop/crates/gv-app/src/daemon_worker.rs` to the active destination/tab plus lightweight event-driven invalidation instead of refetching every list on every mutation/interval.
4. **Zero-knowledge relay pre-encryption compression**
   - Compress plaintext JSON payloads (with a small-payload bypass and length-padding or CRIME/BREACH-safe framing where secrets are never mixed with attacker-controlled input) before AEAD encryption in `packages/engine/transport-core/src/relay/` and `packages/engine/transport-realtime/src/relay-transport.ts`.
