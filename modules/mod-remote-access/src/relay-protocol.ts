import { isCloudMetadataHost, isRestrictedHost } from '@goodvibes/sandbox';
import {
  decodeRelayPairingPayloadCore,
  encodeRelayPairingPayloadCore,
  isLoopbackRelayHost,
  validateRelayUrlSyntax,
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
  RELAY_READ_REPORT_BYTES,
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
  const { hostname } = validateRelayUrlSyntax(rawUrl, { allowInsecureWs: true });
  const isHere = options?.allowLoopback === true && isLoopbackRelayHost(hostname);
  const parsed = validateRelayUrlSyntax(rawUrl, { allowInsecureWs: isHere });
  if (!isHere && (isRestrictedHost(hostname) || isCloudMetadataHost(hostname))) {
    throw new Error(`GoodVibes does not connect to ${hostname}: a relay is on the internet, not in its own network.`);
  }
  return parsed;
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
