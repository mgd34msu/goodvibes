import { isCloudMetadataHost, isRestrictedHost } from '@goodvibes/sandbox';
import {
  base64UrlDecode,
  base64UrlEncode,
  deriveRendezvousId,
  importP256EcdsaPublicKey,
  toArrayBuffer,
  type RelayIdentityKeyPair,
} from './relay-crypto.ts';

/**
 * Zero-knowledge Relay v1 control frames, ECDSA registration ownership proof,
 * 16-byte binary pipe framing, SSRF-safe relay URL validation, and `gvrelay1.*` pairing payload codec
 * lifted from v3 `transport-core/src/relay/{protocol,pairing}.ts`.
 */

export const RELAY_PROTOCOL_VERSION = 1;
export const RELAY_PIPE_ID_BYTES = 16;
export const DEFAULT_MAX_RELAY_MESSAGE_BYTES = 4 * 1024 * 1024;
export const MAX_RELAY_CONTROL_FRAME_BYTES = 64 * 1024;
export const RELAY_PAIRING_PREFIX = 'gvrelay1.';

export type RelayErrorCode =
  | 'bad-frame'
  | 'bad-proof'
  | 'rid-mismatch'
  | 'rid-taken'
  | 'not-registered'
  | 'daemon-offline'
  | 'pipe-limit'
  | 'capacity'
  | 'protocol-version'
  | 'rate-limited'
  | 'message-too-large'
  | 'replaced';

export const RELAY_ERROR_ADVICE: Readonly<Record<RelayErrorCode, string>> = {
  'bad-frame': 'Protocol frame was malformed; reconnect with a supported relay v1 client.',
  'bad-proof': 'Registration challenge signature did not verify against the public key.',
  'rid-mismatch': 'Rendezvous ID does not match the self-certifying hash of the public key.',
  'rid-taken': 'Another daemon holds this rendezvous ID and proof failed.',
  'not-registered': 'Daemon must complete challenge/prove registration before opening pipes.',
  'daemon-offline': 'The target GoodVibes daemon is not currently connected to this relay.',
  'pipe-limit': 'Relay or daemon reached its active pipe capacity limit.',
  capacity: 'Relay server reached its configured daemon or pipe capacity.',
  'protocol-version': 'Incompatible relay protocol version; upgrade client or relay server.',
  'rate-limited': 'Too many relay requests from this address; back off and retry.',
  'message-too-large': 'Encrypted pipe frame exceeded relay maximum frame size.',
  replaced: 'This daemon connection was replaced by a newer authenticated session for the same rendezvous ID.',
};

export type RelayControlFrame =
  | { readonly type: 'register'; readonly version: number; readonly rid: string; readonly pub: string }
  | { readonly type: 'challenge'; readonly nonce: string }
  | { readonly type: 'prove'; readonly rid: string; readonly nonce: string; readonly sig: string }
  | { readonly type: 'registered'; readonly rid: string; readonly replaced: boolean; readonly maxMessageBytes?: number | undefined }
  | { readonly type: 'connect'; readonly version: number; readonly rid: string }
  | { readonly type: 'connected'; readonly rid: string; readonly pipeId: string; readonly maxMessageBytes?: number | undefined }
  | { readonly type: 'pipe-open'; readonly pipeId: string }
  | { readonly type: 'pipe-close'; readonly pipeId: string; readonly reason?: string | undefined }
  | { readonly type: 'ping'; readonly ts: number }
  | { readonly type: 'pong'; readonly ts: number }
  | { readonly type: 'error'; readonly code: RelayErrorCode; readonly message: string };

export interface RelayPairingPayload {
  readonly p: 1;
  readonly u: string; // relay wss:// URL
  readonly r: string; // rendezvousId (`rid_...`)
  readonly k: string; // daemon 65B uncompressed P-256 static pub (base64url)
  readonly c: string; // per-device revocable relay code
  readonly l?: string | undefined; // optional human label
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/** True iff `hostname` is an explicit loopback host (`127.0.0.1`, `localhost`, `::1`). */
export function isLoopbackRelayHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.trim().toLowerCase());
}

/**
 * Validate a relay WebSocket URL using canonical `@goodvibes/sandbox` SSRF rules:
 * - Always rejects embedded credentials (`user:pass@host`) and cloud metadata hosts
 * - Enforces `wss://` for public relays (only allowing `ws://` on loopback when `allowLoopback: true`)
 * - Rejects restricted/private/metadata hosts unless `allowLoopback: true` on an explicit loopback host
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

function registerProofBytes(rid: string, nonce: string): Uint8Array {
  return new TextEncoder().encode(`goodvibes-relay-register-v1\n${rid}\n${nonce}`);
}

export async function signRelayRegisterProof(identity: RelayIdentityKeyPair, nonce: string): Promise<string> {
  const data = registerProofBytes(identity.rendezvousId, nonce);
  const sig = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    identity.ecdsaPrivateKey,
    toArrayBuffer(data),
  );
  return base64UrlEncode(new Uint8Array(sig));
}

export async function verifyRelayRegisterProof(params: {
  readonly rid: string;
  readonly publicKeyBase64Url: string;
  readonly nonce: string;
  readonly signatureBase64Url: string;
}): Promise<{ readonly ok: boolean; readonly code?: RelayErrorCode | undefined }> {
  let rawPub: Uint8Array;
  let sigBytes: Uint8Array;
  try {
    rawPub = base64UrlDecode(params.publicKeyBase64Url);
    sigBytes = base64UrlDecode(params.signatureBase64Url);
  } catch {
    return { ok: false, code: 'bad-frame' };
  }
  if (rawPub.byteLength !== 65 || rawPub[0] !== 0x04) {
    return { ok: false, code: 'bad-frame' };
  }
  const derivedRid = deriveRendezvousId(rawPub);
  if (derivedRid !== params.rid) {
    return { ok: false, code: 'rid-mismatch' };
  }
  if (sigBytes.byteLength !== 64) {
    return { ok: false, code: 'bad-proof' };
  }
  try {
    const pubKey = await importP256EcdsaPublicKey(rawPub);
    const data = registerProofBytes(params.rid, params.nonce);
    const ok = await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      pubKey,
      toArrayBuffer(sigBytes),
      toArrayBuffer(data),
    );
    return ok ? { ok: true } : { ok: false, code: 'bad-proof' };
  } catch {
    return { ok: false, code: 'bad-proof' };
  }
}

export function pipeIdToBytes(pipeIdHex: string): Uint8Array {
  const clean = pipeIdHex.trim().toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(clean)) {
    throw new Error(`Invalid 16-byte hex pipeId: "${pipeIdHex}"`);
  }
  const buf = Buffer.from(clean, 'hex');
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

export function bytesToPipeId(bytes: Uint8Array): string {
  if (bytes.byteLength !== RELAY_PIPE_ID_BYTES) {
    throw new Error(`Expected ${RELAY_PIPE_ID_BYTES}-byte pipeId`);
  }
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('hex');
}

/** Encode daemon<->relay binary frame: `[16-byte pipeId][opaque E2E payload]`. */
export function encodeDaemonPipeFrame(pipeIdHex: string, payload: Uint8Array): Uint8Array {
  const idBytes = pipeIdToBytes(pipeIdHex);
  const out = new Uint8Array(RELAY_PIPE_ID_BYTES + payload.byteLength);
  out.set(idBytes, 0);
  out.set(payload, RELAY_PIPE_ID_BYTES);
  return out;
}

/** Decode daemon<->relay binary frame into `{ pipeId, payload }`. */
export function decodeDaemonPipeFrame(frame: Uint8Array): { readonly pipeId: string; readonly payload: Uint8Array } {
  if (frame.byteLength < RELAY_PIPE_ID_BYTES) {
    throw new Error(`Truncated daemon pipe frame (${frame.byteLength} bytes < ${RELAY_PIPE_ID_BYTES})`);
  }
  return {
    pipeId: bytesToPipeId(frame.subarray(0, RELAY_PIPE_ID_BYTES)),
    payload: frame.subarray(RELAY_PIPE_ID_BYTES),
  };
}

export function parseRelayControlFrame(
  raw: string,
  maxBytes: number = MAX_RELAY_CONTROL_FRAME_BYTES,
): RelayControlFrame | null {
  const limit = Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : MAX_RELAY_CONTROL_FRAME_BYTES;
  if (Buffer.byteLength(raw, 'utf8') > limit) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    if (typeof obj['type'] !== 'string') return null;
    const t = obj['type'];
    switch (t) {
      case 'register':
        if (
          typeof obj['version'] !== 'number'
          || !Number.isFinite(obj['version'])
          || typeof obj['rid'] !== 'string'
          || typeof obj['pub'] !== 'string'
        ) return null;
        return obj as unknown as RelayControlFrame;
      case 'challenge':
        if (typeof obj['nonce'] !== 'string') return null;
        return obj as unknown as RelayControlFrame;
      case 'prove':
        if (typeof obj['rid'] !== 'string' || typeof obj['nonce'] !== 'string' || typeof obj['sig'] !== 'string') return null;
        return obj as unknown as RelayControlFrame;
      case 'registered':
        if (typeof obj['rid'] !== 'string' || typeof obj['replaced'] !== 'boolean') return null;
        if (
          obj['maxMessageBytes'] !== undefined
          && (typeof obj['maxMessageBytes'] !== 'number' || !Number.isFinite(obj['maxMessageBytes']) || obj['maxMessageBytes'] <= 0)
        ) return null;
        return obj as unknown as RelayControlFrame;
      case 'connect':
        if (typeof obj['version'] !== 'number' || !Number.isFinite(obj['version']) || typeof obj['rid'] !== 'string') return null;
        return obj as unknown as RelayControlFrame;
      case 'connected':
        if (typeof obj['rid'] !== 'string' || typeof obj['pipeId'] !== 'string') return null;
        if (
          obj['maxMessageBytes'] !== undefined
          && (typeof obj['maxMessageBytes'] !== 'number' || !Number.isFinite(obj['maxMessageBytes']) || obj['maxMessageBytes'] <= 0)
        ) return null;
        return obj as unknown as RelayControlFrame;
      case 'pipe-open':
        if (typeof obj['pipeId'] !== 'string') return null;
        return obj as unknown as RelayControlFrame;
      case 'pipe-close':
        if (typeof obj['pipeId'] !== 'string') return null;
        if (obj['reason'] !== undefined && typeof obj['reason'] !== 'string') return null;
        return obj as unknown as RelayControlFrame;
      case 'ping':
      case 'pong':
        if (typeof obj['ts'] !== 'number' || !Number.isFinite(obj['ts'])) return null;
        return obj as unknown as RelayControlFrame;
      case 'error':
        if (
          typeof obj['code'] !== 'string'
          || !Object.prototype.hasOwnProperty.call(RELAY_ERROR_ADVICE, obj['code'])
          || typeof obj['message'] !== 'string'
        ) return null;
        return obj as unknown as RelayControlFrame;
      default:
        return null;
    }
  } catch {
    return null;
  }
}

/** Encode compact QR-friendly `gvrelay1.<base64url(JSON)>` pairing string. */
export function encodeRelayPairingPayload(
  payload: RelayPairingPayload,
  options?: { readonly allowLoopback?: boolean | undefined },
): string {
  validateRelayUrl(payload.u, options);
  if (!payload.c.trim()) throw new Error('Relay pairing code cannot be empty');
  const rawPub = base64UrlDecode(payload.k);
  if (deriveRendezvousId(rawPub) !== payload.r) {
    throw new Error('Relay pairing rendezvousId does not match public key');
  }
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  return `${RELAY_PAIRING_PREFIX}${base64UrlEncode(bytes)}`;
}

/** Decode and strictly validate a `gvrelay1.<base64url>` pairing payload. */
export function decodeRelayPairingPayload(
  encoded: string,
  options?: { readonly allowLoopback?: boolean | undefined },
): RelayPairingPayload {
  const trimmed = encoded.trim();
  if (!trimmed.startsWith(RELAY_PAIRING_PREFIX)) {
    throw new Error('Invalid relay pairing prefix (expected gvrelay1.)');
  }
  const jsonBytes = base64UrlDecode(trimmed.slice(RELAY_PAIRING_PREFIX.length));
  const rawParsed: unknown = JSON.parse(new TextDecoder().decode(jsonBytes));
  if (!rawParsed || typeof rawParsed !== 'object' || Array.isArray(rawParsed)) {
    throw new Error('Malformed relay pairing payload');
  }
  const parsed = rawParsed as Partial<RelayPairingPayload>;
  if (
    parsed.p !== 1
    || typeof parsed.u !== 'string'
    || typeof parsed.r !== 'string'
    || typeof parsed.k !== 'string'
    || typeof parsed.c !== 'string'
    || !parsed.c.trim()
  ) {
    throw new Error('Malformed relay pairing payload');
  }
  validateRelayUrl(parsed.u, options);
  const rawPub = base64UrlDecode(parsed.k);
  if (deriveRendezvousId(rawPub) !== parsed.r) {
    throw new Error('Relay pairing payload public key does not match rendezvousId');
  }
  return {
    p: 1,
    u: parsed.u,
    r: parsed.r,
    k: parsed.k,
    c: parsed.c.trim(),
    ...(typeof parsed.l === 'string' && parsed.l.trim() ? { l: parsed.l.trim() } : {}),
  };
}
