import {
  DEFAULT_MAX_TUNNEL_MESSAGE_BYTES,
  DEFAULT_TUNNEL_FRAGMENT_CHUNK_BYTES,
  MAX_CONCURRENT_FRAGMENT_STREAMS,
  MAX_TUNNEL_FRAGMENTS,
  RELAY_CODE_HEADER,
  RELAY_FRAME_OVERHEAD_BYTES,
  RELAY_VIA_HEADER,
  RelayTunnelSession,
  TunnelFragmentJoiner,
  decodeTunnelMessage,
  encodeTunnelMessage,
  fragmentTunnelBytes,
  isRelayTunneledRequest,
  tunnelFragmentRawChunkBytes,
  tunnelFrameLimit,
  type FragmentJoinOutcome,
  type RelayCipherSuite,
  type RelayKeyAgreement,
  type RelayTunnelMessage,
  type RelayTunnelResponse,
  type RelayTunnelSessionOptions,
  type RelayTunnelStreamCallbacks,
} from '@goodvibes/relay-protocol';
import type { RelaySocket } from './relay-server.ts';

export {
  DEFAULT_MAX_TUNNEL_MESSAGE_BYTES,
  DEFAULT_TUNNEL_FRAGMENT_CHUNK_BYTES,
  MAX_CONCURRENT_FRAGMENT_STREAMS,
  MAX_TUNNEL_FRAGMENTS,
  RELAY_CODE_HEADER,
  RELAY_FRAME_OVERHEAD_BYTES,
  RELAY_VIA_HEADER,
  TunnelFragmentJoiner,
  decodeTunnelMessage,
  encodeTunnelMessage,
  fragmentTunnelBytes,
  isRelayTunneledRequest,
  tunnelFragmentRawChunkBytes,
  tunnelFrameLimit,
  type FragmentJoinOutcome,
  type RelayTunnelMessage,
};

/**
 * Client-side E2EE tunnel session (`RelayTunnelClient`) backed directly by canonical
 * `@goodvibes/relay-protocol` `RelayTunnelSession` (Noise-NK P-256 & X25519 negotiation,
 * AES-256-GCM & ChaCha20-Poly1305 AEAD, `fetch()`, `AbortSignal`, and `TunnelFragmentJoiner`).
 */

export type TunnelClientResponse = RelayTunnelResponse;
export type TunnelStreamCallbacks = RelayTunnelStreamCallbacks;

export interface RelayTunnelClientOptions {
  readonly rendezvousId: string;
  readonly daemonStaticPub: Uint8Array | string;
  readonly relayCode?: string | undefined;
  readonly cipherSuite?: RelayCipherSuite | undefined;
  readonly keyAgreement?: RelayKeyAgreement | undefined;
  readonly maxBufferedStreamBytes?: number | undefined;
  readonly handshakeTimeoutMs?: number | undefined;
}

export class RelayTunnelClient extends RelayTunnelSession {
  constructor(socket: RelaySocket, options: RelayTunnelClientOptions) {
    const sessionOpts: RelayTunnelSessionOptions = {
      ...options,
      clientLabel: 'RelayTunnelClient',
    };
    super(socket, sessionOpts);
  }
}
