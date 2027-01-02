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
  type LargerMessages,
  type RelayCipherSuite,
  type RelayKeyAgreement,
  type RelayTunnelRequestInput,
  type RelayTunnelResponse,
  type RelayTunnelSocketPort,
  type RelayVerificationCode,
} from '@goodvibes/relay-protocol';
import { NotConnectedError } from './connection-errors.ts';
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
  /** In a code for a paired device: which sign-in goes with it. */
  readonly signInMark?: string | undefined;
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
    throw new NotConnectedError('The address of a relay on another computer has to begin with wss://');
  }
  return parsed;
}

export type ClientRelaySocket = RelayTunnelSocketPort;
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
  readonly largerMessages?: LargerMessages | undefined;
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

const importTunnel = (): Promise<typeof import('./relay-tunnel.ts')> => import('./relay-tunnel.ts');
const importRedeem = (): Promise<typeof import('./relay-pair-redeem.ts')> => import('./relay-pair-redeem.ts');
/** Each answers undefined while its part can't be had. */
let getTunnel: () => Promise<typeof import('./relay-tunnel.ts') | undefined> = importTunnel;
let getRedeem: () => Promise<typeof import('./relay-pair-redeem.ts') | undefined> = importRedeem;

/** For an app whose files come from a server that can be away: `asPart` makes sure that a part comes later by itself then. */
export function loadRelayPartsWith(asPart: <T>(load: () => Promise<T>) => () => Promise<T | undefined>): void {
  getTunnel = asPart(importTunnel);
  getRedeem = asPart(importRedeem);
}

async function relayPart<T>(get: () => Promise<T | undefined>): Promise<T> {
  let cause: unknown;
  const part = await get().catch((err: unknown) => {
    cause = err;
    return undefined;
  });
  if (part !== undefined) return part;
  throw new NotConnectedError('The part of GoodVibes for connections over a relay is not on this device yet. It loads as soon as the computer this page came from can be reached.', cause);
}

/** Has both parts here before they are needed, so that this device can still be paired when nothing but a relay can be reached. */
export async function loadRelayParts(): Promise<void> {
  await Promise.all([importTunnel(), importRedeem()]);
  await Promise.all([getTunnel(), getRedeem()]);
}

/**
 * Loads what a connection over a relay needs. A client does it as soon as it knows such a route: then nothing waits for it
 * later, and an installed web app has it stored for when nothing but the relay can be reached.
 */
export const loadRelayTunnel = (): Promise<typeof import('./relay-tunnel.ts')> => relayPart(getTunnel);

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
  return (await relayPart(getRedeem)).redeemPairingCodeOverRelay(opts);
}
