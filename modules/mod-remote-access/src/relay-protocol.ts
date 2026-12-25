import { isCloudMetadataHost, isRestrictedHost } from '@goodvibes/sandbox';
import {
  decodeRelayPairingPayloadCore,
  encodeRelayPairingPayloadCore,
  isLoopbackRelayHost,
  type RelayPairingPayload,
} from '@goodvibes/relay-protocol';

export {
  DEFAULT_MAX_RELAY_MESSAGE_BYTES,
  MAX_RELAY_CONTROL_FRAME_BYTES,
  RELAY_ERROR_ADVICE,
  RELAY_PAIRING_PREFIX,
  RELAY_PIPE_BYTES_PER_SECOND,
  RELAY_PIPE_ID_BYTES,
  RELAY_PROTOCOL_VERSION,
  bytesToPipeId,
  decodeDaemonPipeFrame,
  encodeDaemonPipeFrame,
  isLoopbackRelayHost,
  isRelayCipherSuite,
  isRelayKeyAgreement,
  parseRelayControlFrame,
  pipeIdToBytes,
  relayFrameCharge,
  signRelayRegisterProof,
  verifyRelayRegisterProof,
  type RelayCipherSuite,
  type RelayControlFrame,
  type RelayErrorCode,
  type RelayKeyAgreement,
  type RelayPairingPayload,
  type RelayRegisterSignerPort,
} from '@goodvibes/relay-protocol';

/**
 * SSRF-guarded relay URL validation and pairing codec layering `@goodvibes/sandbox`
 * host rules over the canonical `@goodvibes/relay-protocol` control & binary framing codecs.
 */

export function validateRelayUrl(
  rawUrl: string,
  options?: { readonly allowLoopback?: boolean | undefined },
): URL {
  const trimmed = rawUrl.trim();
  if (!trimmed) throw new Error('Relay URL cannot be empty');
  const parsed = new URL(trimmed);
  if (parsed.username || parsed.password) {
    throw new Error('Embedded credentials are not allowed in relay URL');
  }
  const host = parsed.hostname.toLowerCase();
  if (isCloudMetadataHost(host)) {
    throw new Error(`Blocked cloud metadata host in relay URL: ${parsed.hostname}`);
  }
  const isLoopback = isLoopbackRelayHost(host);
  if (parsed.protocol === 'wss:') {
    if (isRestrictedHost(host) && !(options?.allowLoopback && isLoopback)) {
      throw new Error(`Blocked restricted relay host: ${parsed.hostname}`);
    }
    return parsed;
  }
  if (parsed.protocol === 'ws:') {
    if (options?.allowLoopback && isLoopback) {
      return parsed;
    }
    throw new Error(`Public relay URL must use wss:// (got ${parsed.protocol})`);
  }
  throw new Error(`Relay URL must use wss:// (got ${parsed.protocol})`);
}

/** Encode compact QR-friendly `gvrelay1.<base64url(JSON)>` pairing string with SSRF validation. */
export function encodeRelayPairingPayload(
  payload: RelayPairingPayload,
  options?: { readonly allowLoopback?: boolean | undefined },
): string {
  return encodeRelayPairingPayloadCore(payload, {
    validateUrl: (raw) => validateRelayUrl(raw, options),
  });
}

/** Decode and strictly validate a `gvrelay1.<base64url>` pairing payload with SSRF validation. */
export function decodeRelayPairingPayload(
  encoded: string,
  options?: { readonly allowLoopback?: boolean | undefined },
): RelayPairingPayload {
  return decodeRelayPairingPayloadCore(encoded, {
    validateUrl: (raw) => validateRelayUrl(raw, options),
  });
}
