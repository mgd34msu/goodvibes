import { base64UrlEncode } from './base64url.ts';
import { bytesToHex, constantTimeEqualBytes, sha256Bytes } from './crypto.ts';

/**
 * Shared relay-code format constants, SHA-256 hashing, constant-time verification,
 * and runtime-neutral generator for per-device revocable relay codes.
 */

export const MAX_RELAY_CODES = 64;
export const RELAY_CODE_PREFIX = 'gvrc_';
export const RELAY_CODE_ID_PREFIX = 'rc_';

export interface RelayCodeRecord {
  readonly id: string;
  readonly deviceId: string;
  readonly name: string;
  readonly createdAt: number;
  readonly lastSeenAt?: number | undefined;
  readonly revokedAt?: number | undefined;
  /** Where the code leads. Unknown for one that was made before version 4.7.2. */
  readonly relayUrl?: string | undefined;
  /** The device got it without anybody asking for it, as each one does in a group of computers. */
  readonly isByItself?: boolean | undefined;
}

const textEncoder = new TextEncoder();

export function hashRelayCode(rawCode: string): string {
  return bytesToHex(sha256Bytes(rawCode));
}

/**
 * Says which sign-in a relay code goes with, so that a browser that keeps several finds the one for this computer.
 * Nobody can sign in with it, or find the sign-in by it.
 */
export const markOfSignIn = (tokenHash: string): string =>
  base64UrlEncode(sha256Bytes(`goodvibes-relay-sign-in:${tokenHash}`).slice(0, 12));

export function constantTimeEqualHex(a: string, b: string): boolean {
  return constantTimeEqualBytes(textEncoder.encode(a), textEncoder.encode(b));
}

export function generateRelayCode(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return `${RELAY_CODE_PREFIX}${base64UrlEncode(bytes)}`;
}

export function isValidRelayCodeFormat(rawCode: string): boolean {
  const trimmed = rawCode.trim();
  return trimmed.startsWith(RELAY_CODE_PREFIX) && trimmed.length >= RELAY_CODE_PREFIX.length + 16;
}
