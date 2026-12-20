/**
 * Zero-Knowledge Rendezvous Relay Server + Real Bun.serve WebSocket Adapter + Daemon Registration Client + Stream Pump
 * lifted from v3 `daemon-api/src/{relay-server,relay-registration}.ts`.
 *
 * Thin compatibility facade re-exporting all relay runtime primitives from `./relay/*`.
 */

export {
  AddressRateLimiter,
  MAX_RATE_LIMITER_IPS,
  type RelaySocket,
} from './relay/rate-limiter.ts';

export {
  MAX_PIPE_HANDSHAKE_FRAME_BYTES,
  RelayServer,
  type RelayServerOptions,
} from './relay/server-core.ts';

export {
  DaemonStreamPump,
  MAX_STREAM_PUMP_CHUNKS,
  RelayDaemonRegistration,
  type ClosePipesPresentingOptions,
  type DaemonLocalResponse,
  type RelayRegistrationState,
} from './relay/daemon-registration.ts';

export {
  createBunRelayServer,
  createMemoryRelaySocketPair,
  startRelayServerHost,
  type BunRelayServerHandle,
  type RelayServerHostHandle,
  type RelayServerHostOptions,
  type RelayServerHostTlsOptions,
} from './relay/bun-host.ts';

export {
  ChunkedByteBuffer,
  connectRelayWebSocket,
} from './relay/pinned-ws-dialer.ts';
