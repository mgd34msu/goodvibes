/*
 * What every client needs to know of connections over a relay: their addresses and types. The connection itself, with its
 * encryption, is in `relay-tunnel.ts`, which is only loaded when there is such a connection.
 */
import {
  RELAY_PAIRING_PREFIX,
  base64UrlDecode,
  base64UrlEncode,
  isLoopbackRelayHost,
  validateRelayUrlSyntax,
  type RelayCipherSuite,
  type RelayKeyAgreement,
  type RelayTunnelRequestInput,
  type RelayTunnelResponse,
  type RelayTunnelSocketPort,
  type RelayTunnelStreamCallbacks,
  type RelayVerificationCode,
} from '@goodvibes/relay-protocol';
import type { RedeemPairingCodeOverRelayOptions, RelayedPairingRedeemResult } from './relay-pair-redeem.ts';

export const CLIENT_RELAY_PAIRING_PREFIX = RELAY_PAIRING_PREFIX;

export {
  base64UrlDecode as relayBase64UrlDecode,
  base64UrlEncode as relayBase64UrlEncode,
  type RedeemPairingCodeOverRelayOptions,
  type RelayCipherSuite,
  type RelayedPairingRedeemResult,
  type RelayKeyAgreement,
  type RelayVerificationCode,
};

export interface ParsedRelayPairingPayload {
  readonly relayUrl: string;
  readonly rendezvousId: string;
  readonly daemonStaticPub: Uint8Array;
  readonly daemonStaticPubBase64Url: string;
  readonly relayCode: string;
  readonly label?: string | undefined;
}

export function validateClientRelayUrl(
  rawUrl: string,
  options?: { readonly allowInsecureWs?: boolean | undefined },
): URL {
  const parsed = validateRelayUrlSyntax(rawUrl, { allowInsecureWs: true });
  if (parsed.protocol === 'ws:') {
    if (options?.allowInsecureWs || isLoopbackRelayHost(parsed.hostname)) {
      return parsed;
    }
    throw new Error('The address of a relay on another computer has to begin with wss://');
  }
  return parsed;
}

export type ClientRelaySocket = RelayTunnelSocketPort;
export type ClientTunnelStreamCallbacks = RelayTunnelStreamCallbacks;
export type ClientTunnelRequestInput = RelayTunnelRequestInput;
export type ClientTunnelResponse = RelayTunnelResponse;

export interface ClientRelayTunnelOptions {
  readonly rendezvousId: string;
  readonly daemonStaticPub: Uint8Array | string;
  readonly relayCode?: string | undefined;
  readonly cipherSuite?: RelayCipherSuite | undefined;
  readonly keyAgreement?: RelayKeyAgreement | undefined;
  readonly maxBufferedStreamBytes?: number | undefined;
  readonly handshakeTimeoutMs?: number | undefined;
}

export interface ClientRelayDialOptions extends ClientRelayTunnelOptions {
  readonly relayUrl: string;
  readonly allowInsecureWs?: boolean | undefined;
  readonly webSocketImpl?: typeof WebSocket | undefined;
  readonly socketFactory?: ((url: string, signal?: AbortSignal) => Promise<ClientRelaySocket>) | undefined;
}

export interface ClientRelayOptions {
  readonly relayUrl?: string | undefined;
  readonly rendezvousId?: string | undefined;
  readonly daemonStaticPub?: Uint8Array | string | undefined;
  readonly relayCode?: string | undefined;
  readonly cipherSuite?: RelayCipherSuite | undefined;
  readonly keyAgreement?: RelayKeyAgreement | undefined;
  readonly handshakeTimeoutMs?: number | undefined;
  readonly maxBufferedStreamBytes?: number | undefined;
  readonly socketFactory?: ((url: string, signal?: AbortSignal) => Promise<ClientRelaySocket>) | undefined;
  readonly dialer?: RelayTunnelDialer | undefined;
}

export interface RelayTunnelConnection {
  readonly isConnected: boolean;
  /** When the relay last sent anything, a piece of a larger message included. */
  readonly lastReceivedAt?: number | undefined;
  /** Bytes that have not left this device yet. */
  readonly bufferedAmount?: number | undefined;
  readonly activePipeId: string | null;
  readonly transcriptHash: Uint8Array | null;
  readonly verificationCode: RelayVerificationCode | null;
  ping(ts?: number): Promise<number>;
  request(input: ClientTunnelRequestInput): Promise<ClientTunnelResponse>;
  cancelRequest(id: string): Promise<void>;
  fetch(input: string | URL, init?: RequestInit): Promise<Response>;
  close(reason?: string): void;
  onClose(cb: (error?: Error) => void): () => void;
}

export interface RelayTunnelDialer {
  dial(options: ClientRelayDialOptions, signal?: AbortSignal): Promise<RelayTunnelConnection>;
}

/**
 * Loads what a connection over a relay needs. A client does it as soon as it knows such a route: then nothing waits for it
 * later, and an installed web app has it stored for when nothing but the relay can be reached.
 */
export async function loadRelayTunnel(): Promise<typeof import('./relay-tunnel.ts')> {
  try {
    return await import('./relay-tunnel.ts');
  } catch (err) {
    throw new Error('The part of GoodVibes for connections over a relay could not be loaded. Reload the page when the network is back.', { cause: err });
  }
}

/** Opens the WebSocket to the relay, does the handshake and returns the tunnel. */
export const relayDialer: RelayTunnelDialer = {
  dial: async (options, signal) => (await loadRelayTunnel()).dialRelayTunnel(options, signal),
};

/** Decode and cryptographically verify a `gvrelay1.<base64url(JSON)>` pairing string. */
export async function parseRelayPairingPayload(
  encoded: string,
  options?: { readonly allowInsecureWs?: boolean | undefined },
): Promise<ParsedRelayPairingPayload> {
  return (await loadRelayTunnel()).decodeRelayPairing(encoded, options);
}

/** Redeem a one-time daemon pairing code over an authenticated E2EE Noise-NK relay tunnel (`POST /api/pair/redeem`). */
export async function redeemPairingCodeOverRelay(
  opts: RedeemPairingCodeOverRelayOptions,
): Promise<RelayedPairingRedeemResult> {
  const { redeemPairingCodeOverRelay: runRedeem } = await import('./relay-pair-redeem.ts');
  return runRedeem(opts);
}
