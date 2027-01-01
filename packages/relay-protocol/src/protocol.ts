import { RELAY_PAIRING_PREFIX, validateRelayUrlSyntax } from './address.ts';
import { base64UrlDecode, base64UrlEncode } from './base64url.ts';
import {
  bytesToHex,
  deriveRendezvousId,
  hexToBytes,
  importP256EcdsaPublicKey,
  isRelayCipherSuite,
  isRelayKeyAgreement,
  toArrayBuffer,
  type RelayCipherSuite,
  type RelayKeyAgreement,
} from './crypto.ts';

/**
 * Canonical Zero-Knowledge Relay v1 wire protocol:
 * - Control frames (`register`, `challenge`, `prove`, `registered`, `connect`, `connected`, `pipe-open`, `pipe-close`, `ping`, `pong`, `error`)
 * - ECDSA P-256 registration ownership proof sign/verify
 * - 16-byte binary daemon<->relay pipe framing
 * - `gvrelay1.*` pairing payload codec
 * - Encrypted HTTP/SSE tunnel message codec and bounded sequential fragment joiner
 */

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export const RELAY_PROTOCOL_VERSION = 1;
export const RELAY_PIPE_ID_BYTES = 16;
export const MAX_RELAY_HANDSHAKE_FRAME_BYTES = 128;
export const DEFAULT_MAX_RELAY_MESSAGE_BYTES = 4 * 1024 * 1024;
export const MAX_RELAY_CONTROL_FRAME_BYTES = 64 * 1024;
/** Both sides count a frame as at least this much, so that a client is never sent more small ones than it can keep waiting. */
const MIN_FRAME_CHARGE_BYTES = 8 * 1024;
export const relayFrameCharge = (frameBytes: number): number => Math.max(MIN_FRAME_CHARGE_BYTES, frameBytes);

export const RELAY_VIA_HEADER = 'x-goodvibes-via-relay';
export const RELAY_CODE_HEADER = 'x-goodvibes-relay-code';
/** With a request: its answer may come in pieces, however large it is. Apps of 4.4.0 and older don't say so and get it in one message. */
export const RELAY_IN_PIECES_HEADER = 'x-goodvibes-in-pieces';
/** With a request: where the web app that sends it is open. No browser says so here, and a passkey belongs to the address it was made at. */
export const RELAY_PAGE_HEADER = 'x-goodvibes-page';
export const MAX_TUNNEL_FRAGMENTS = 65_536;
export const MAX_CONCURRENT_FRAGMENT_STREAMS = 4;
export const RELAY_FRAME_OVERHEAD_BYTES = 1024;
export const DEFAULT_MAX_TUNNEL_MESSAGE_BYTES = 32 * 1024 * 1024;
export const DEFAULT_PRE_AUTH_MAX_TUNNEL_MESSAGE_BYTES = 16 * 1024;
export const DEFAULT_TUNNEL_FRAGMENT_CHUNK_BYTES = 256 * 1024;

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
  | {
      readonly type: 'connect';
      readonly version: number;
      readonly rid: string;
      readonly keyAgreement?: RelayKeyAgreement | undefined;
      readonly cipherSuite?: RelayCipherSuite | undefined;
    }
  | {
      readonly type: 'connected';
      readonly rid: string;
      readonly pipeId: string;
      readonly maxMessageBytes?: number | undefined;
      readonly keyAgreement?: RelayKeyAgreement | undefined;
      readonly cipherSuite?: RelayCipherSuite | undefined;
    }
  | {
      readonly type: 'pipe-open';
      readonly pipeId: string;
      readonly keyAgreement?: RelayKeyAgreement | undefined;
      readonly cipherSuite?: RelayCipherSuite | undefined;
    }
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
  readonly h?: string | undefined; // `markOfSignIn` of the paired device it was made for
}

export interface RelayRegisterSignerPort {
  readonly rendezvousId: string;
  readonly ecdsaPrivateKey: CryptoKey;
}

function registerProofBytes(rid: string, nonce: string): Uint8Array {
  return textEncoder.encode(`goodvibes-relay-register-v1\n${rid}\n${nonce}`);
}

export async function signRelayRegisterProof(identity: RelayRegisterSignerPort, nonce: string): Promise<string> {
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
  return hexToBytes(clean);
}

export function bytesToPipeId(bytes: Uint8Array): string {
  if (bytes.byteLength !== RELAY_PIPE_ID_BYTES) {
    throw new Error(`Expected ${RELAY_PIPE_ID_BYTES}-byte pipeId`);
  }
  return bytesToHex(bytes);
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

function isRelayErrorCode(value: unknown): value is RelayErrorCode {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(RELAY_ERROR_ADVICE, value);
}

export function parseRelayControlFrame(
  raw: string,
  maxBytes: number = MAX_RELAY_CONTROL_FRAME_BYTES,
): RelayControlFrame | null {
  const limit = Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : MAX_RELAY_CONTROL_FRAME_BYTES;
  // Every UTF-16 code unit encodes to >= 1 UTF-8 byte, so fast-reject oversized strings before allocating.
  if (raw.length > limit) return null;
  if (textEncoder.encode(raw).byteLength > limit) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    if (typeof obj['type'] !== 'string') return null;
    const t = obj['type'];
    switch (t) {
      case 'register': {
        const version = obj['version'];
        const rid = obj['rid'];
        const pub = obj['pub'];
        if (
          typeof version !== 'number'
          || !Number.isFinite(version)
          || typeof rid !== 'string'
          || typeof pub !== 'string'
        ) return null;
        return { type: 'register', version, rid, pub };
      }
      case 'challenge': {
        const nonce = obj['nonce'];
        if (typeof nonce !== 'string') return null;
        return { type: 'challenge', nonce };
      }
      case 'prove': {
        const rid = obj['rid'];
        const nonce = obj['nonce'];
        const sig = obj['sig'];
        if (typeof rid !== 'string' || typeof nonce !== 'string' || typeof sig !== 'string') return null;
        return { type: 'prove', rid, nonce, sig };
      }
      case 'registered': {
        const rid = obj['rid'];
        const replaced = obj['replaced'];
        const maxMessageBytes = obj['maxMessageBytes'];
        if (typeof rid !== 'string' || typeof replaced !== 'boolean') return null;
        if (
          maxMessageBytes !== undefined
          && (typeof maxMessageBytes !== 'number' || !Number.isFinite(maxMessageBytes) || maxMessageBytes <= 0)
        ) return null;
        return maxMessageBytes === undefined
          ? { type: 'registered', rid, replaced }
          : { type: 'registered', rid, replaced, maxMessageBytes };
      }
      case 'connect': {
        const version = obj['version'];
        const rid = obj['rid'];
        const keyAgreement = obj['keyAgreement'];
        const cipherSuite = obj['cipherSuite'];
        if (typeof version !== 'number' || !Number.isFinite(version) || typeof rid !== 'string') return null;
        if (keyAgreement !== undefined && !isRelayKeyAgreement(keyAgreement)) return null;
        if (cipherSuite !== undefined && !isRelayCipherSuite(cipherSuite)) return null;
        return {
          type: 'connect',
          version,
          rid,
          ...(keyAgreement === undefined ? {} : { keyAgreement }),
          ...(cipherSuite === undefined ? {} : { cipherSuite }),
        };
      }
      case 'connected': {
        const rid = obj['rid'];
        const pipeId = obj['pipeId'];
        const maxMessageBytes = obj['maxMessageBytes'];
        const keyAgreement = obj['keyAgreement'];
        const cipherSuite = obj['cipherSuite'];
        if (typeof rid !== 'string' || typeof pipeId !== 'string') return null;
        if (
          maxMessageBytes !== undefined
          && (typeof maxMessageBytes !== 'number' || !Number.isFinite(maxMessageBytes) || maxMessageBytes <= 0)
        ) return null;
        if (keyAgreement !== undefined && !isRelayKeyAgreement(keyAgreement)) return null;
        if (cipherSuite !== undefined && !isRelayCipherSuite(cipherSuite)) return null;
        return {
          type: 'connected',
          rid,
          pipeId,
          ...(maxMessageBytes === undefined ? {} : { maxMessageBytes }),
          ...(keyAgreement === undefined ? {} : { keyAgreement }),
          ...(cipherSuite === undefined ? {} : { cipherSuite }),
        };
      }
      case 'pipe-open': {
        const pipeId = obj['pipeId'];
        const keyAgreement = obj['keyAgreement'];
        const cipherSuite = obj['cipherSuite'];
        if (typeof pipeId !== 'string') return null;
        if (keyAgreement !== undefined && !isRelayKeyAgreement(keyAgreement)) return null;
        if (cipherSuite !== undefined && !isRelayCipherSuite(cipherSuite)) return null;
        return {
          type: 'pipe-open',
          pipeId,
          ...(keyAgreement === undefined ? {} : { keyAgreement }),
          ...(cipherSuite === undefined ? {} : { cipherSuite }),
        };
      }
      case 'pipe-close': {
        const pipeId = obj['pipeId'];
        const reason = obj['reason'];
        if (typeof pipeId !== 'string') return null;
        if (reason !== undefined && typeof reason !== 'string') return null;
        return reason === undefined
          ? { type: 'pipe-close', pipeId }
          : { type: 'pipe-close', pipeId, reason };
      }
      case 'ping':
      case 'pong': {
        const ts = obj['ts'];
        if (typeof ts !== 'number' || !Number.isFinite(ts)) return null;
        return { type: t, ts };
      }
      case 'error': {
        const code = obj['code'];
        const message = obj['message'];
        if (!isRelayErrorCode(code) || typeof message !== 'string') return null;
        return { type: 'error', code, message };
      }
      default:
        return null;
    }
  } catch {
    return null;
  }
}

export interface RelayPairingCodecOptions {
  readonly validateUrl?: ((rawUrl: string) => URL) | undefined;
  readonly allowInsecureWs?: boolean | undefined;
}

/** Encode compact QR-friendly `gvrelay1.<base64url(JSON)>` pairing string. */
export function encodeRelayPairingPayloadCore(
  payload: RelayPairingPayload,
  options?: RelayPairingCodecOptions,
): string {
  const validate = options?.validateUrl ?? ((u: string) => validateRelayUrlSyntax(u, { allowInsecureWs: options?.allowInsecureWs }));
  validate(payload.u);
  if (!payload.c.trim()) throw new Error('Relay pairing code cannot be empty');
  const rawPub = base64UrlDecode(payload.k);
  if (deriveRendezvousId(rawPub) !== payload.r) {
    throw new Error('Relay pairing rendezvousId does not match public key');
  }
  const bytes = textEncoder.encode(JSON.stringify(payload));
  return `${RELAY_PAIRING_PREFIX}${base64UrlEncode(bytes)}`;
}

const CODE_NOT_WHOLE = 'This relay code is not whole or was changed. Copy it again from the other computer.';

/** Decode and strictly validate a `gvrelay1.<base64url>` pairing payload. */
export function decodeRelayPairingPayloadCore(
  encoded: string,
  options?: RelayPairingCodecOptions,
): RelayPairingPayload {
  const trimmed = encoded.trim();
  if (!trimmed.startsWith(RELAY_PAIRING_PREFIX)) {
    throw new Error(`A relay code begins with ${RELAY_PAIRING_PREFIX}`);
  }
  let rawParsed: unknown;
  try {
    rawParsed = JSON.parse(textDecoder.decode(base64UrlDecode(trimmed.slice(RELAY_PAIRING_PREFIX.length))));
  } catch (err) {
    throw new Error(CODE_NOT_WHOLE, { cause: err });
  }
  if (!rawParsed || typeof rawParsed !== 'object' || Array.isArray(rawParsed)) {
    throw new Error(CODE_NOT_WHOLE);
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
    throw new Error(CODE_NOT_WHOLE);
  }
  const validate = options?.validateUrl ?? ((u: string) => validateRelayUrlSyntax(u, { allowInsecureWs: options?.allowInsecureWs }));
  validate(parsed.u);
  const rawPub = base64UrlDecode(parsed.k);
  // Somebody else's key in it would send this device to somebody else's computer.
  if (deriveRendezvousId(rawPub) !== parsed.r) {
    throw new Error(CODE_NOT_WHOLE);
  }
  return {
    p: 1,
    u: parsed.u,
    r: parsed.r,
    k: parsed.k,
    c: parsed.c.trim(),
    ...(typeof parsed.l === 'string' && parsed.l.trim() ? { l: parsed.l.trim() } : {}),
    ...(typeof parsed.h === 'string' && parsed.h ? { h: parsed.h } : {}),
  };
}

// ─── Encrypted HTTP/SSE Tunnel Framing & Bounded Fragment Reassembly ─────────

/** What stands around a piece of a message in its frame. */
const FRAGMENT_ENVELOPE_BYTES = 256;

export function tunnelFrameLimit(maxMessageBytes: number): number {
  return Math.max(2048, maxMessageBytes - RELAY_FRAME_OVERHEAD_BYTES);
}

/**
 * Compute raw fragment chunk size accounting for 4/3 base64url expansion + JSON envelope + AEAD + pipeId overhead.
 */
export function tunnelFragmentRawChunkBytes(maxMessageBytes: number): number {
  const limit = Math.min(DEFAULT_TUNNEL_FRAGMENT_CHUNK_BYTES, tunnelFrameLimit(maxMessageBytes));
  return Math.max(1024, Math.floor(((limit - FRAGMENT_ENVELOPE_BYTES) * 3) / 4));
}

/** How large the frame gets that carries a piece of so many bytes. */
export const tunnelFragmentFrameBytes = (chunkBytes: number): number => Math.ceil(chunkBytes / 3) * 4 + FRAGMENT_ENVELOPE_BYTES;

/**
 * `readReports` on a request says that the client can tell what it has read; on a message of the service it asks for it.
 * Neither side sends `read` to one that doesn't know it. With `tellsSoon` it tells also a little within a moment.
 */
export type RelayTunnelMessage = RelayTunnelMessageKind & { readonly readReports?: true | undefined; readonly tellsSoon?: true | undefined };

type RelayTunnelMessageKind =
  | {
      readonly kind: 'request';
      readonly id: string;
      readonly method: string;
      readonly path: string;
      readonly headers: Readonly<Record<string, string>>;
      readonly bodyBase64?: string | undefined;
    }
  | { readonly kind: 'request-cancel'; readonly id: string }
  /** The charges of all frames that the client has read since the handshake. */
  | { readonly kind: 'read'; readonly id: string; readonly total: number }
  /** The client asks the service to keep the rest of one answer back, or to go on with it. */
  | { readonly kind: 'stream-hold'; readonly id: string; readonly isHeld: boolean }
  | {
      readonly kind: 'response';
      readonly id: string;
      readonly status: number;
      readonly headers: Readonly<Record<string, string>>;
      readonly bodyBase64?: string | undefined;
    }
  | {
      readonly kind: 'stream-open';
      readonly id: string;
      readonly status: number;
      readonly headers: Readonly<Record<string, string>>;
      /** The service understands `stream-hold` for this answer. To one that doesn't say so it is never sent. */
      readonly canHold?: true | undefined;
    }
  | { readonly kind: 'stream-data'; readonly id: string; readonly chunkBase64: string }
  | { readonly kind: 'stream-overflow'; readonly id: string; readonly droppedChunks: number }
  | { readonly kind: 'stream-close'; readonly id: string; readonly error?: string | undefined }
  | {
      readonly kind: 'fragment';
      readonly id: string;
      readonly index: number;
      readonly total: number;
      readonly dataBase64: string;
    };

function hasTruthyRelayFlag(raw: string | readonly string[] | undefined): boolean {
  if (raw === undefined) return false;
  const values = Array.isArray(raw) ? raw : [raw];
  for (const entry of values) {
    if (typeof entry !== 'string') continue;
    if (entry.split(',').some((part) => {
      const t = part.trim().toLowerCase();
      return t === '1' || t === 'true';
    })) {
      return true;
    }
  }
  return false;
}

export function isRelayTunneledRequest(
  headers: Headers | Readonly<Record<string, string | readonly string[] | undefined>>,
): boolean {
  if (headers instanceof Headers) {
    return hasTruthyRelayFlag(headers.get(RELAY_VIA_HEADER) ?? undefined);
  }
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === RELAY_VIA_HEADER && hasTruthyRelayFlag(v)) return true;
  }
  return false;
}

export function encodeTunnelMessage(msg: RelayTunnelMessage): Uint8Array {
  return textEncoder.encode(JSON.stringify(msg));
}

const DISALLOWED_HEADER_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
export const HTTP_METHOD_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,32}$/;
export const HTTP_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,256}$/;

/** True iff `status` is a Fetch null-body status (`101`, `204`, `205`, `304`) where `Response` body MUST be `null`. */
export function isNullBodyHttpStatus(status: number): boolean {
  return status === 101 || status === 204 || status === 205 || status === 304;
}

export function validateTunnelHeaders(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Malformed relay tunnel message: headers must be a plain object');
  }
  const proto = Object.getPrototypeOf(raw) as unknown;
  if (proto !== Object.prototype && proto !== null) {
    throw new Error('Malformed relay tunnel message: headers must be a plain object');
  }
  const out: Record<string, string> = {};
  const seenLower = new Set<string>();
  for (const key of Object.keys(raw)) {
    const lower = key.toLowerCase();
    if (DISALLOWED_HEADER_KEYS.has(key) || DISALLOWED_HEADER_KEYS.has(lower)) {
      throw new Error('Malformed relay tunnel message: disallowed header key');
    }
    if (!HTTP_HEADER_NAME_RE.test(key)) {
      throw new Error('Malformed relay tunnel message: invalid header key');
    }
    if (seenLower.has(lower)) {
      throw new Error('Malformed relay tunnel message: duplicate case-insensitive header key');
    }
    seenLower.add(lower);
    const val = (raw as Record<string, unknown>)[key];
    if (typeof val !== 'string') {
      throw new Error('Malformed relay tunnel message: header values must be strings');
    }
    if (/[\r\n\0]/.test(val)) {
      throw new Error('Malformed relay tunnel message: invalid header value characters');
    }
    out[key] = val;
  }
  return out;
}

export function decodeTunnelMessage(
  bytes: Uint8Array,
  maxBytes: number = DEFAULT_MAX_TUNNEL_MESSAGE_BYTES,
): RelayTunnelMessage {
  const limit = Number.isFinite(maxBytes) && maxBytes > 0
    ? Math.floor(maxBytes)
    : DEFAULT_MAX_TUNNEL_MESSAGE_BYTES;
  if (bytes.byteLength > limit) {
    throw new Error(`Malformed relay tunnel message: payload (${bytes.byteLength} bytes) exceeds maximum (${limit} bytes)`);
  }
  const parsed: unknown = JSON.parse(textDecoder.decode(bytes));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Malformed relay tunnel message');
  }
  const rec = parsed as Record<string, unknown>;
  const kind = rec['kind'];
  const id = rec['id'];
  if (typeof kind !== 'string' || typeof id !== 'string' || id.length === 0 || id.length > 256) {
    throw new Error('Malformed relay tunnel message: invalid kind or id');
  }
  const message = decodeMessageOfKind(kind, id, rec);
  if (rec['readReports'] !== true) return message;
  return { ...message, readReports: true, ...(rec['tellsSoon'] === true ? { tellsSoon: true } : {}) };
}

function decodeMessageOfKind(kind: string, id: string, rec: Record<string, unknown>): RelayTunnelMessage {
  switch (kind) {
    case 'request': {
      const method = rec['method'];
      const path = rec['path'];
      const bodyBase64 = rec['bodyBase64'];
      if (typeof method !== 'string' || !HTTP_METHOD_TOKEN_RE.test(method)) {
        throw new Error('Malformed relay tunnel request: invalid method');
      }
      const normalizedMethod = method.toUpperCase();
      if (typeof path !== 'string' || path.length === 0 || path.length > 8192) {
        throw new Error('Malformed relay tunnel request: invalid path');
      }
      if (bodyBase64 !== undefined && typeof bodyBase64 !== 'string') {
        throw new Error('Malformed relay tunnel request: invalid bodyBase64');
      }
      const headers = validateTunnelHeaders(rec['headers']);
      return {
        kind: 'request',
        id,
        method: normalizedMethod,
        path,
        headers,
        ...(bodyBase64 !== undefined ? { bodyBase64 } : {}),
      };
    }
    case 'request-cancel':
      return { kind: 'request-cancel', id };
    case 'read': {
      const total = rec['total'];
      if (typeof total !== 'number' || !Number.isSafeInteger(total) || total < 0) {
        throw new Error('Malformed relay tunnel read: invalid total');
      }
      return { kind: 'read', id, total };
    }
    case 'stream-hold': {
      const isHeld = rec['isHeld'];
      if (typeof isHeld !== 'boolean') throw new Error('Malformed relay tunnel stream-hold: invalid isHeld');
      return { kind: 'stream-hold', id, isHeld };
    }
    case 'response': {
      const status = rec['status'];
      const bodyBase64 = rec['bodyBase64'];
      if (typeof status !== 'number' || !Number.isInteger(status) || status < 100 || status > 599) {
        throw new Error('Malformed relay tunnel response: invalid status');
      }
      if (bodyBase64 !== undefined && typeof bodyBase64 !== 'string') {
        throw new Error('Malformed relay tunnel response: invalid bodyBase64');
      }
      const headers = validateTunnelHeaders(rec['headers']);
      return {
        kind: 'response',
        id,
        status,
        headers,
        ...(bodyBase64 !== undefined ? { bodyBase64 } : {}),
      };
    }
    case 'stream-open': {
      const status = rec['status'];
      if (typeof status !== 'number' || !Number.isInteger(status) || status < 100 || status > 599) {
        throw new Error('Malformed relay tunnel stream-open: invalid status');
      }
      const headers = validateTunnelHeaders(rec['headers']);
      return { kind: 'stream-open', id, status, headers, ...(rec['canHold'] === true ? { canHold: true } : {}) };
    }
    case 'stream-data': {
      const chunkBase64 = rec['chunkBase64'];
      if (typeof chunkBase64 !== 'string') {
        throw new Error('Malformed relay tunnel stream-data: invalid chunkBase64');
      }
      return { kind: 'stream-data', id, chunkBase64 };
    }
    case 'stream-overflow': {
      const droppedChunks = rec['droppedChunks'];
      if (typeof droppedChunks !== 'number' || !Number.isInteger(droppedChunks) || droppedChunks < 0) {
        throw new Error('Malformed relay tunnel stream-overflow: invalid droppedChunks');
      }
      return { kind: 'stream-overflow', id, droppedChunks };
    }
    case 'stream-close': {
      const error = rec['error'];
      if (error !== undefined && typeof error !== 'string') {
        throw new Error('Malformed relay tunnel stream-close: invalid error');
      }
      return {
        kind: 'stream-close',
        id,
        ...(error !== undefined ? { error } : {}),
      };
    }
    case 'fragment': {
      const index = rec['index'];
      const total = rec['total'];
      const dataBase64 = rec['dataBase64'];
      if (typeof total !== 'number' || !Number.isInteger(total) || total < 1 || total > MAX_TUNNEL_FRAGMENTS) {
        throw new Error('Malformed relay tunnel fragment: invalid total');
      }
      if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= total) {
        throw new Error('Malformed relay tunnel fragment: invalid index');
      }
      if (typeof dataBase64 !== 'string') {
        throw new Error('Malformed relay tunnel fragment: invalid dataBase64');
      }
      return { kind: 'fragment', id, index, total, dataBase64 };
    }
    default:
      throw new Error(`Malformed relay tunnel message: unknown kind "${kind}"`);
  }
}

/**
 * Split a large encoded tunnel message into sequential `fragment` frames when exceeding `chunkBytes`.
 */
export function fragmentTunnelBytes(
  id: string,
  encoded: Uint8Array,
  chunkBytes = DEFAULT_TUNNEL_FRAGMENT_CHUNK_BYTES,
): RelayTunnelMessage[] {
  const step = Math.max(1024, chunkBytes);
  const total = Math.max(1, Math.ceil(encoded.byteLength / step));
  if (total > MAX_TUNNEL_FRAGMENTS) {
    throw new Error(`Tunnel payload requires ${total} fragments (exceeds max ${MAX_TUNNEL_FRAGMENTS})`);
  }
  const out: RelayTunnelMessage[] = [];
  for (let i = 0; i < total; i += 1) {
    const slice = encoded.subarray(i * step, Math.min(encoded.byteLength, (i + 1) * step));
    out.push({
      kind: 'fragment',
      id,
      index: i,
      total,
      dataBase64: base64UrlEncode(slice),
    });
  }
  return out;
}

export type FragmentJoinOutcome =
  | { readonly state: 'pending' }
  | { readonly state: 'complete'; readonly message: RelayTunnelMessage }
  | { readonly state: 'error'; readonly code: 'malformed' | 'too-large'; readonly reason: string };

/** Minimum accounting charge per fragment chunk to cover object/array overhead and prevent zero/tiny-byte fragment amplification. */
export const MIN_TUNNEL_FRAGMENT_CHARGE_BYTES = 256;

/**
 * Bounded, strictly sequential in-order fragment joiner (`TunnelFragmentJoiner`).
 * Rejects out-of-order/inconsistent totals (`malformed`), empty fragments, caps cumulative
 * charged bytes & per-message fragment count (`too-large`), and clears abandoned partials on `interrupt()`.
 */
export class TunnelFragmentJoiner {
  private readonly inflight = new Map<
    string,
    {
      readonly total: number;
      nextIndex: number;
      rawBytes: number;
      chargedBytes: number;
      readonly chunks: Uint8Array[];
    }
  >();
  private totalBufferedBytes = 0;
  private maxBytes: number;
  private maxConcurrent: number;
  private maxFragments: number;

  constructor(
    maxBytes = DEFAULT_MAX_TUNNEL_MESSAGE_BYTES,
    maxConcurrent = MAX_CONCURRENT_FRAGMENT_STREAMS,
    maxFragments = MAX_TUNNEL_FRAGMENTS,
  ) {
    this.maxBytes = Math.max(1024, Math.floor(maxBytes));
    this.maxConcurrent = Math.max(1, Math.floor(maxConcurrent));
    this.maxFragments = Math.max(1, Math.min(MAX_TUNNEL_FRAGMENTS, Math.floor(maxFragments)));
  }

  /** Update reassembly limits (e.g., promoting a pipe from tight pre-auth limits after relay-code authentication). */
  setLimits(maxBytes: number, maxConcurrent?: number, maxFragments?: number): void {
    this.maxBytes = Math.max(1024, Math.floor(maxBytes));
    if (maxConcurrent !== undefined) {
      this.maxConcurrent = Math.max(1, Math.floor(maxConcurrent));
    }
    if (maxFragments !== undefined) {
      this.maxFragments = Math.max(1, Math.min(MAX_TUNNEL_FRAGMENTS, Math.floor(maxFragments)));
    }
  }

  private deleteInflight(id: string): void {
    const existing = this.inflight.get(id);
    if (existing) {
      this.totalBufferedBytes = Math.max(0, this.totalBufferedBytes - existing.chargedBytes);
      this.inflight.delete(id);
    }
  }

  feed(msg: RelayTunnelMessage): FragmentJoinOutcome {
    if (msg.kind !== 'fragment') {
      return { state: 'complete', message: msg };
    }
    if (!Number.isInteger(msg.total) || msg.total < 1 || msg.total > MAX_TUNNEL_FRAGMENTS) {
      this.deleteInflight(msg.id);
      return { state: 'error', code: 'malformed', reason: `Invalid fragment total: ${msg.total}` };
    }
    if (msg.total > this.maxFragments) {
      this.deleteInflight(msg.id);
      return { state: 'error', code: 'too-large', reason: `Fragment count ${msg.total} exceeds cap (${this.maxFragments})` };
    }
    if (!Number.isInteger(msg.index) || msg.index < 0 || msg.index >= msg.total) {
      this.deleteInflight(msg.id);
      return { state: 'error', code: 'malformed', reason: `Invalid fragment index: ${msg.index}/${msg.total}` };
    }
    let bytes: Uint8Array;
    try {
      bytes = base64UrlDecode(msg.dataBase64);
    } catch {
      this.deleteInflight(msg.id);
      return { state: 'error', code: 'malformed', reason: 'Invalid base64url in tunnel fragment' };
    }
    if (bytes.byteLength === 0) {
      this.deleteInflight(msg.id);
      return { state: 'error', code: 'malformed', reason: 'Empty tunnel fragment is forbidden' };
    }

    let state = this.inflight.get(msg.id);
    if (!state) {
      if (msg.index !== 0) {
        return { state: 'error', code: 'malformed', reason: `Expected fragment 0 for "${msg.id}", got ${msg.index}` };
      }
      if (this.inflight.size >= this.maxConcurrent) {
        return { state: 'error', code: 'too-large', reason: `Concurrent fragmented tunnel messages exceed cap (${this.maxConcurrent})` };
      }
      state = { total: msg.total, nextIndex: 0, rawBytes: 0, chargedBytes: 0, chunks: [] };
      this.inflight.set(msg.id, state);
    } else if (state.total !== msg.total || msg.index !== state.nextIndex) {
      this.deleteInflight(msg.id);
      return { state: 'error', code: 'malformed', reason: `Out-of-order or mismatched fragment for "${msg.id}"` };
    }

    const charge = Math.max(bytes.byteLength, MIN_TUNNEL_FRAGMENT_CHARGE_BYTES);
    if (
      state.rawBytes + bytes.byteLength > this.maxBytes
      || state.chargedBytes + charge > this.maxBytes
      || this.totalBufferedBytes + charge > this.maxBytes
    ) {
      this.deleteInflight(msg.id);
      return { state: 'error', code: 'too-large', reason: `Reassembled tunnel message exceeds ${this.maxBytes} bytes` };
    }

    state.rawBytes += bytes.byteLength;
    state.chargedBytes += charge;
    this.totalBufferedBytes += charge;
    state.chunks.push(bytes);
    state.nextIndex += 1;

    if (state.nextIndex < state.total) {
      return { state: 'pending' };
    }

    this.deleteInflight(msg.id);
    const merged = new Uint8Array(state.rawBytes);
    let offset = 0;
    for (const c of state.chunks) {
      merged.set(c, offset);
      offset += c.byteLength;
    }
    try {
      const inner = decodeTunnelMessage(merged);
      if (inner.kind === 'fragment') {
        return { state: 'error', code: 'malformed', reason: 'Nested fragment frames are forbidden' };
      }
      if (typeof inner.id !== 'string' || inner.id !== msg.id) {
        return {
          state: 'error',
          code: 'malformed',
          reason: `Reassembled tunnel message id "${String(inner.id)}" does not match outer fragment id "${msg.id}"`,
        };
      }
      return { state: 'complete', message: inner };
    } catch {
      return { state: 'error', code: 'malformed', reason: 'Reassembled tunnel JSON is invalid' };
    }
  }

  interrupt(id?: string): void {
    if (id) {
      this.deleteInflight(id);
    } else {
      this.inflight.clear();
      this.totalBufferedBytes = 0;
    }
  }

  pendingCount(): number {
    return this.inflight.size;
  }

  bufferedBytes(): number {
    return this.totalBufferedBytes;
  }
}
