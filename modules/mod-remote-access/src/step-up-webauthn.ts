import { createPublicKey } from 'node:crypto';
import {
  base64UrlDecode,
  base64UrlEncode,
  concatBytes,
  constantTimeEqualBytes,
  ed25519Verify,
  importEd25519PublicKey,
  importP256EcdsaPublicKey,
  isValidEd25519Point,
  sha256Bytes,
  toArrayBuffer,
} from './relay-crypto.ts';

/**
 * Pure Web Crypto + node:crypto WebAuthn registration & assertion verifier lifted from
 * v3 `platform/relay/step-up-webauthn.ts` and extended for full multi-algorithm COSE support:
 * - Bounded CBOR decoder (`MAX_CBOR_MAP_PAIRS = 64`, `MAX_CBOR_DEPTH = 8`)
 * - COSE_Key parsing for EC2 ES256 (P-256), OKP EdDSA (Ed25519), and RSA RS256
 * - Real WebAuthn registration verification (`webauthn.create`, CBOR `attestationObject`,
 *   `authData` `rpIdHash`, `UP`/`UV`/`AT` flags, `aaguid`, `credentialId`, embedded COSE key)
 * - Real WebAuthn assertion verification (`webauthn.get`, strict canonical ASN.1 DER -> P1363
 *   for P-256, raw 64B Ed25519, RSASSA-PKCS1-v1_5 SHA-256, monotonic `signCount` clone detection)
 */

const MAX_CBOR_MAP_PAIRS = 64;
const MAX_CBOR_DEPTH = 8;

export type WebAuthnKeyAlgorithm = 'ES256' | 'EdDSA' | 'RS256';

export type WebAuthnRefusalCode =
  | 'malformed-cose-key'
  | 'unsupported-key-algorithm'
  | 'malformed-client-data'
  | 'wrong-client-data-type'
  | 'challenge-mismatch'
  | 'origin-mismatch'
  | 'malformed-authenticator-data'
  | 'malformed-attestation-object'
  | 'missing-attested-credential-data'
  | 'rp-id-hash-mismatch'
  | 'user-not-present'
  | 'user-not-verified'
  | 'malformed-signature'
  | 'invalid-signature'
  | 'sign-count-regression';

export interface WebAuthnAssertionInput {
  readonly credentialId: string;
  readonly clientDataJSONBase64Url: string;
  readonly authenticatorDataBase64Url: string;
  readonly signatureBase64Url: string;
}

export interface WebAuthnRegistrationInput {
  readonly clientDataJSONBase64Url: string;
  /** Either CBOR `attestationObject` (`{ fmt, authData, attStmt }`) or raw `authenticatorData` with AT flag set. */
  readonly attestationObjectBase64Url?: string | undefined;
  readonly authenticatorDataBase64Url?: string | undefined;
}

export interface WebAuthnVerifyResult {
  readonly ok: boolean;
  readonly refusalCode?: WebAuthnRefusalCode | undefined;
  readonly reason?: string | undefined;
  readonly nextSignCount?: number | undefined;
  readonly userVerified?: boolean | undefined;
}

export interface WebAuthnRegistrationResult {
  readonly ok: boolean;
  readonly refusalCode?: WebAuthnRefusalCode | undefined;
  readonly reason?: string | undefined;
  readonly credentialId?: string | undefined;
  readonly publicKeyCoseBase64Url?: string | undefined;
  readonly algorithm?: WebAuthnKeyAlgorithm | undefined;
  readonly signCount?: number | undefined;
  readonly aaguidHex?: string | undefined;
  readonly attestationFormat?: string | undefined;
  readonly userVerified?: boolean | undefined;
}

export type DecodedCoseKey =
  | { readonly algorithm: 'ES256'; readonly rawPublicKey: Uint8Array } // 65B uncompressed P-256
  | { readonly algorithm: 'EdDSA'; readonly rawPublicKey: Uint8Array } // 32B raw Ed25519
  | { readonly algorithm: 'RS256'; readonly modulus: Uint8Array; readonly exponent: Uint8Array };

type CborValue = number | string | boolean | null | Uint8Array | CborValue[] | Map<number | string, CborValue>;

function decodeCborPrefix(buf: Uint8Array, offset = 0): { readonly value: CborValue; readonly nextOffset: number } {
  let pos = offset;

  const readUint = (ai: number): number => {
    if (ai < 24) return ai;
    if (ai === 24) {
      if (pos + 1 > buf.byteLength) throw new Error('CBOR truncated uint8');
      return buf[pos++]!;
    }
    if (ai === 25) {
      if (pos + 2 > buf.byteLength) throw new Error('CBOR truncated uint16');
      const v = (buf[pos]! << 8) | buf[pos + 1]!;
      pos += 2;
      return v;
    }
    if (ai === 26) {
      if (pos + 4 > buf.byteLength) throw new Error('CBOR truncated uint32');
      const v = new DataView(buf.buffer, buf.byteOffset + pos, 4).getUint32(0, false);
      pos += 4;
      return v;
    }
    throw new Error(`Unsupported CBOR additional info: ${ai}`);
  };

  const readItem = (depth: number): CborValue => {
    if (depth > MAX_CBOR_DEPTH) throw new Error('CBOR nesting depth exceeded');
    if (pos >= buf.byteLength) throw new Error('Unexpected end of CBOR');
    const initial = buf[pos++]!;
    const major = initial >> 5;
    const ai = initial & 0x1f;

    if (major === 0) return readUint(ai);
    if (major === 1) return -1 - readUint(ai);
    if (major === 2) {
      const len = readUint(ai);
      if (pos + len > buf.byteLength) throw new Error('CBOR truncated byte string');
      const out = buf.subarray(pos, pos + len);
      pos += len;
      return out;
    }
    if (major === 3) {
      const len = readUint(ai);
      if (pos + len > buf.byteLength) throw new Error('CBOR truncated text string');
      const out = new TextDecoder().decode(buf.subarray(pos, pos + len));
      pos += len;
      return out;
    }
    if (major === 4) {
      const len = readUint(ai);
      if (len > MAX_CBOR_MAP_PAIRS) throw new Error('CBOR array too large');
      const arr: CborValue[] = [];
      for (let i = 0; i < len; i += 1) arr.push(readItem(depth + 1));
      return arr;
    }
    if (major === 5) {
      const len = readUint(ai);
      if (len > MAX_CBOR_MAP_PAIRS) throw new Error('CBOR map too large');
      const map = new Map<number | string, CborValue>();
      for (let i = 0; i < len; i += 1) {
        const k = readItem(depth + 1);
        const v = readItem(depth + 1);
        if (typeof k !== 'number' && typeof k !== 'string') throw new Error('CBOR map key must be int or string');
        map.set(k, v);
      }
      return map;
    }
    if (major === 7) {
      if (ai === 20) return false;
      if (ai === 21) return true;
      if (ai === 22 || ai === 23) return null;
      throw new Error(`Unsupported CBOR simple value: ${ai}`);
    }
    throw new Error(`Unsupported CBOR major type: ${major}`);
  };

  const value = readItem(0);
  return { value, nextOffset: pos };
}

function decodeCborValue(buf: Uint8Array): CborValue {
  const { value, nextOffset } = decodeCborPrefix(buf, 0);
  if (nextOffset !== buf.byteLength) throw new Error('Trailing bytes after CBOR object');
  return value;
}

function encodeCborUintHeader(major: number, len: number): Uint8Array {
  const m = major << 5;
  if (len < 24) return new Uint8Array([m | len]);
  if (len <= 0xff) return new Uint8Array([m | 24, len]);
  if (len <= 0xffff) return new Uint8Array([m | 25, (len >> 8) & 0xff, len & 0xff]);
  const out = new Uint8Array(5);
  out[0] = m | 26;
  new DataView(out.buffer).setUint32(1, len, false);
  return out;
}

function encodeCborBstr(bytes: Uint8Array): Uint8Array {
  return concatBytes(encodeCborUintHeader(2, bytes.byteLength), bytes);
}

function encodeCborTstr(str: string): Uint8Array {
  const bytes = new TextEncoder().encode(str);
  return concatBytes(encodeCborUintHeader(3, bytes.byteLength), bytes);
}

function unsignedBytesToBigInt(bytes: Uint8Array): bigint {
  let acc = 0n;
  for (let i = 0; i < bytes.byteLength; i += 1) {
    acc = (acc << 8n) | BigInt(bytes[i]!);
  }
  return acc;
}

/**
 * Decode a COSE_Key CBOR map supporting:
 * - EC2 ES256 (P-256): `kty=2, alg=-7, crv=1, -2: x(32B), -3: y(32B)`
 * - OKP EdDSA (Ed25519): `kty=1, alg=-8, crv=6, -2: x(32B)`
 * - RSA RS256: `kty=3, alg=-257, -1: n(>=256B), -2: e(>=1B)`
 *
 * Synchronously validates cryptographic curve/key importability via `node:crypto` `createPublicKey`
 * so off-curve P-256 points or bogus RSA/Ed25519 keys are rejected before registration.
 */
export function decodeCosePublicKey(
  coseBytes: Uint8Array,
): { readonly ok: true; readonly key: DecodedCoseKey } | { readonly ok: false; readonly code: WebAuthnRefusalCode; readonly reason: string } {
  let decoded: CborValue;
  try {
    decoded = decodeCborValue(coseBytes);
  } catch (err) {
    return { ok: false, code: 'malformed-cose-key', reason: err instanceof Error ? err.message : 'Invalid CBOR COSE key' };
  }
  if (!(decoded instanceof Map)) {
    return { ok: false, code: 'malformed-cose-key', reason: 'COSE key must be a CBOR map' };
  }
  const kty = decoded.get(1);
  const alg = decoded.get(3);

  // EC2 / ES256 / P-256
  if (kty === 2 && alg === -7 && decoded.get(-1) === 1) {
    const x = decoded.get(-2);
    const y = decoded.get(-3);
    if (!(x instanceof Uint8Array) || x.byteLength !== 32 || !(y instanceof Uint8Array) || y.byteLength !== 32) {
      return { ok: false, code: 'malformed-cose-key', reason: 'COSE P-256 coordinates must be 32-byte strings' };
    }
    try {
      const pub = createPublicKey({
        key: { kty: 'EC', crv: 'P-256', x: base64UrlEncode(x), y: base64UrlEncode(y) },
        format: 'jwk',
      });
      if (pub.asymmetricKeyType !== 'ec') {
        return { ok: false, code: 'malformed-cose-key', reason: 'COSE P-256 public key failed EC import check' };
      }
    } catch {
      return { ok: false, code: 'malformed-cose-key', reason: 'COSE P-256 coordinates do not represent a valid point on curve P-256' };
    }
    const raw = new Uint8Array(65);
    raw[0] = 0x04;
    raw.set(x, 1);
    raw.set(y, 33);
    return { ok: true, key: { algorithm: 'ES256', rawPublicKey: raw } };
  }

  // OKP / EdDSA / Ed25519
  if (kty === 1 && alg === -8 && decoded.get(-1) === 6) {
    const x = decoded.get(-2);
    if (!(x instanceof Uint8Array) || x.byteLength !== 32) {
      return { ok: false, code: 'malformed-cose-key', reason: 'COSE Ed25519 public key must be a 32-byte string' };
    }
    if (!isValidEd25519Point(x)) {
      return { ok: false, code: 'malformed-cose-key', reason: 'COSE Ed25519 public key is not a valid canonical point on Ed25519' };
    }
    try {
      const pub = importEd25519PublicKey(x);
      if (pub.asymmetricKeyType !== 'ed25519') {
        return { ok: false, code: 'malformed-cose-key', reason: 'COSE Ed25519 public key failed SPKI import check' };
      }
    } catch {
      return { ok: false, code: 'malformed-cose-key', reason: 'COSE Ed25519 public key failed SPKI import check' };
    }
    return { ok: true, key: { algorithm: 'EdDSA', rawPublicKey: new Uint8Array(x) } };
  }

  // RSA / RS256
  if (kty === 3 && alg === -257) {
    const n = decoded.get(-1);
    const e = decoded.get(-2);
    if (!(n instanceof Uint8Array) || n.byteLength < 256 || n.byteLength > 1024 || !(e instanceof Uint8Array) || e.byteLength < 1 || e.byteLength > 8) {
      return { ok: false, code: 'malformed-cose-key', reason: 'COSE RS256 key requires >=2048-bit modulus and valid exponent' };
    }
    // Strip leading zeros to verify true modulus bit length and oddness
    let firstNonZero = 0;
    while (firstNonZero < n.byteLength && n[firstNonZero] === 0) firstNonZero += 1;
    const strippedN = n.subarray(firstNonZero);
    if (strippedN.byteLength < 256 || (strippedN[strippedN.byteLength - 1]! & 1) === 0) {
      return { ok: false, code: 'malformed-cose-key', reason: 'COSE RS256 modulus must be an odd >=2048-bit integer' };
    }
    const expVal = unsignedBytesToBigInt(e);
    if (expVal < 3n || (expVal & 1n) === 0n) {
      return { ok: false, code: 'malformed-cose-key', reason: 'COSE RS256 exponent must be an odd integer >= 3' };
    }
    try {
      const pub = createPublicKey({
        key: { kty: 'RSA', n: base64UrlEncode(strippedN), e: base64UrlEncode(e) },
        format: 'jwk',
      });
      if (pub.asymmetricKeyType !== 'rsa' || (pub.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) {
        return { ok: false, code: 'malformed-cose-key', reason: 'COSE RS256 key failed cryptographic RSA import validation' };
      }
    } catch {
      return { ok: false, code: 'malformed-cose-key', reason: 'COSE RS256 key failed cryptographic RSA import validation' };
    }
    return { ok: true, key: { algorithm: 'RS256', modulus: new Uint8Array(strippedN), exponent: new Uint8Array(e) } };
  }

  return { ok: false, code: 'unsupported-key-algorithm', reason: 'Only COSE ES256 (P-256), EdDSA (Ed25519), and RS256 passkeys are supported' };
}

/**
 * Decode a COSE_Key EC2 P-256 (`kty=2, alg=-7, crv=1, x=32B, y=32B`) into a 65-byte uncompressed P-256 point.
 */
export function decodeCoseP256PublicKey(
  coseBytes: Uint8Array,
): { readonly ok: true; readonly rawPublicKey: Uint8Array } | { readonly ok: false; readonly code: WebAuthnRefusalCode; readonly reason: string } {
  const res = decodeCosePublicKey(coseBytes);
  if (!res.ok) return res;
  if (res.key.algorithm !== 'ES256') {
    return { ok: false, code: 'unsupported-key-algorithm', reason: 'Expected COSE EC2 ES256 (P-256) passkey' };
  }
  return { ok: true, rawPublicKey: res.key.rawPublicKey };
}

/**
 * Encode a 65-byte uncompressed P-256 point into canonical CBOR COSE_Key (ES256 / P-256) bytes.
 */
export function encodeCoseP256PublicKey(rawPublicKey: Uint8Array): Uint8Array {
  if (rawPublicKey.byteLength !== 65 || rawPublicKey[0] !== 0x04) {
    throw new Error('Expected 65-byte uncompressed P-256 public key');
  }
  const x = rawPublicKey.subarray(1, 33);
  const y = rawPublicKey.subarray(33, 65);
  const prefix = new Uint8Array([
    0xa5, // map of 5 pairs
    0x01, 0x02, // 1: 2 (EC2)
    0x03, 0x26, // 3: -7 (ES256)
    0x20, 0x01, // -1: 1 (P-256)
    0x21, 0x58, 0x20, // -2: bytes(32)
  ]);
  const mid = new Uint8Array([
    0x22, 0x58, 0x20, // -3: bytes(32)
  ]);
  return concatBytes(prefix, x, mid, y);
}

/**
 * Encode a 32-byte raw Ed25519 public key into canonical CBOR COSE_Key (OKP / EdDSA / Ed25519).
 */
export function encodeCoseEd25519PublicKey(rawPublicKey32: Uint8Array): Uint8Array {
  if (rawPublicKey32.byteLength !== 32) {
    throw new Error('Expected 32-byte raw Ed25519 public key');
  }
  const prefix = new Uint8Array([
    0xa4, // map of 4 pairs
    0x01, 0x01, // 1: 1 (OKP)
    0x03, 0x27, // 3: -8 (EdDSA)
    0x20, 0x06, // -1: 6 (Ed25519)
    0x21, 0x58, 0x20, // -2: bytes(32)
  ]);
  return concatBytes(prefix, rawPublicKey32);
}

/**
 * Encode RSA modulus & exponent bytes into canonical CBOR COSE_Key (RSA / RS256).
 */
export function encodeCoseRs256PublicKey(modulus: Uint8Array, exponent: Uint8Array): Uint8Array {
  if (modulus.byteLength < 256 || exponent.byteLength < 1) {
    throw new Error('Expected >=2048-bit RSA modulus and non-empty exponent');
  }
  // map(4): { 1: 3 (RSA), 3: -257 (RS256 -> major 1, uint 256 => 0x39 0x01 0x00), -1: n, -2: e }
  const prefix = new Uint8Array([
    0xa4,
    0x01, 0x03,
    0x03, 0x39, 0x01, 0x00,
    0x20,
  ]);
  return concatBytes(prefix, encodeCborBstr(modulus), new Uint8Array([0x21]), encodeCborBstr(exponent));
}

/**
 * Build a CBOR `attestationObject` (`{ fmt: "none", authData, attStmt: {} }`) for WebAuthn registration ceremonies/tests.
 */
export function encodeNoneAttestationObject(authData: Uint8Array): Uint8Array {
  return concatBytes(
    new Uint8Array([0xa3]), // map(3)
    encodeCborTstr('fmt'),
    encodeCborTstr('none'),
    encodeCborTstr('attStmt'),
    new Uint8Array([0xa0]), // {}
    encodeCborTstr('authData'),
    encodeCborBstr(authData),
  );
}

/**
 * Strictly convert a canonical ASN.1 DER ECDSA P-256 signature (`SEQUENCE { INTEGER r, INTEGER s }`)
 * into a 64-byte IEEE-P1363 `r || s` signature for Web Crypto `subtle.verify`.
 */
export function derEcdsaToP1363(der: Uint8Array): Uint8Array | null {
  if (der.byteLength < 8 || der[0] !== 0x30) return null;
  let pos = 1;
  const seqLen = der[pos++]!;
  if (seqLen & 0x80) return null;
  if (pos + seqLen !== der.byteLength) return null;

  const readInt = (): Uint8Array | null => {
    if (pos + 2 > der.byteLength || der[pos++] !== 0x02) return null;
    const len = der[pos++]!;
    if (len === 0 || (len & 0x80) || pos + len > der.byteLength) return null;
    const slice = der.subarray(pos, pos + len);
    pos += len;
    if (slice[0]! & 0x80) return null;
    if (slice.byteLength > 1 && slice[0] === 0x00 && !(slice[1]! & 0x80)) return null;
    const stripped = slice[0] === 0x00 ? slice.subarray(1) : slice;
    if (stripped.byteLength === 0 || stripped.byteLength > 32) return null;
    const padded = new Uint8Array(32);
    padded.set(stripped, 32 - stripped.byteLength);
    return padded;
  };

  const r = readInt();
  const s = readInt();
  if (!r || !s || pos !== der.byteLength) return null;
  return concatBytes(r, s);
}

/**
 * Convert a 64-byte IEEE-P1363 signature into canonical ASN.1 DER (helpful for WebAuthn fixtures & tools).
 */
export function p1363ToDerEcdsa(sig64: Uint8Array): Uint8Array {
  if (sig64.byteLength !== 64) throw new Error('Expected 64-byte P1363 signature');
  const encodeInt = (part: Uint8Array): Uint8Array => {
    let i = 0;
    while (i < part.byteLength - 1 && part[i] === 0) i += 1;
    const trimmed = part.subarray(i);
    const needsZero = (trimmed[0]! & 0x80) !== 0;
    const out = new Uint8Array(2 + trimmed.byteLength + (needsZero ? 1 : 0));
    out[0] = 0x02;
    out[1] = trimmed.byteLength + (needsZero ? 1 : 0);
    if (needsZero) {
      out[2] = 0x00;
      out.set(trimmed, 3);
    } else {
      out.set(trimmed, 2);
    }
    return out;
  };
  const rDer = encodeInt(sig64.subarray(0, 32));
  const sDer = encodeInt(sig64.subarray(32, 64));
  const body = concatBytes(rDer, sDer);
  return concatBytes(new Uint8Array([0x30, body.byteLength]), body);
}

function originAllowed(actual: string, expected: string | readonly string[]): boolean {
  const normalizedActual = actual.trim().toLowerCase();
  if (!normalizedActual || normalizedActual === 'null') return false;
  if (typeof expected === 'string') {
    const normalizedExpected = expected.trim().toLowerCase();
    if (!normalizedExpected || normalizedExpected === 'null') return false;
    return actual === expected;
  }
  return expected.some((candidate) => {
    const normalizedCandidate = candidate.trim().toLowerCase();
    return Boolean(normalizedCandidate) && normalizedCandidate !== 'null' && actual === candidate;
  });
}

/**
 * Verify a real WebAuthn registration ceremony (`webauthn.create`):
 * - Checks `clientDataJSON` (`type === 'webauthn.create'`, constant-time challenge match, origin)
 * - Decodes CBOR `attestationObject` (`fmt`, `authData`, `attStmt`) or raw `authenticatorData`
 * - Verifies `rpIdHash`, `UP` flag, optional `UV` flag, and `AT` (attested credential data) flag
 * - Extracts `aaguid`, `credentialId`, initial `signCount`, and embedded COSE public key (ES256 / EdDSA / RS256)
 */
export function verifyWebAuthnRegistration(params: {
  readonly registration: WebAuthnRegistrationInput;
  readonly expectedChallengeBase64Url: string;
  readonly expectedOrigin: string | readonly string[];
  readonly expectedRpId: string;
  readonly requireUserVerification?: boolean | undefined;
}): WebAuthnRegistrationResult {
  let clientDataBytes: Uint8Array;
  let clientData: { type?: unknown; challenge?: unknown; origin?: unknown; crossOrigin?: unknown };
  try {
    clientDataBytes = base64UrlDecode(params.registration.clientDataJSONBase64Url);
    const parsed: unknown = JSON.parse(new TextDecoder().decode(clientDataBytes));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, refusalCode: 'malformed-client-data', reason: 'clientDataJSON must decode to a JSON object' };
    }
    clientData = parsed as typeof clientData;
  } catch {
    return { ok: false, refusalCode: 'malformed-client-data', reason: 'clientDataJSON is not valid base64url JSON' };
  }
  if (clientData.type !== 'webauthn.create') {
    return { ok: false, refusalCode: 'wrong-client-data-type', reason: `Expected clientData.type "webauthn.create", got "${String(clientData.type)}"` };
  }
  if (typeof clientData.challenge !== 'string') {
    return { ok: false, refusalCode: 'challenge-mismatch', reason: 'clientData.challenge missing' };
  }
  if (!constantTimeEqualBytes(new TextEncoder().encode(params.expectedChallengeBase64Url), new TextEncoder().encode(clientData.challenge))) {
    return { ok: false, refusalCode: 'challenge-mismatch', reason: 'WebAuthn registration challenge mismatch' };
  }
  if (typeof clientData.origin !== 'string' || !originAllowed(clientData.origin, params.expectedOrigin)) {
    return { ok: false, refusalCode: 'origin-mismatch', reason: `Origin "${String(clientData.origin)}" is not allowed` };
  }
  if (clientData.crossOrigin === true || (clientData.crossOrigin !== undefined && clientData.crossOrigin !== false)) {
    return { ok: false, refusalCode: 'origin-mismatch', reason: 'Cross-origin WebAuthn registration is not allowed' };
  }

  let authData: Uint8Array;
  let attestationFormat = 'none';
  if (params.registration.attestationObjectBase64Url) {
    let attBytes: Uint8Array;
    try {
      attBytes = base64UrlDecode(params.registration.attestationObjectBase64Url);
    } catch {
      return { ok: false, refusalCode: 'malformed-attestation-object', reason: 'attestationObject is not valid base64url' };
    }
    let decoded: CborValue;
    try {
      decoded = decodeCborValue(attBytes);
    } catch (err) {
      return { ok: false, refusalCode: 'malformed-attestation-object', reason: err instanceof Error ? err.message : 'Invalid CBOR attestationObject' };
    }
    if (!(decoded instanceof Map)) {
      return { ok: false, refusalCode: 'malformed-attestation-object', reason: 'attestationObject must be a CBOR map' };
    }
    const fmtVal = decoded.get('fmt');
    const authVal = decoded.get('authData');
    if (typeof fmtVal !== 'string' || !(authVal instanceof Uint8Array)) {
      return { ok: false, refusalCode: 'malformed-attestation-object', reason: 'attestationObject missing fmt or authData' };
    }
    attestationFormat = fmtVal;
    authData = authVal;
  } else if (params.registration.authenticatorDataBase64Url) {
    try {
      authData = base64UrlDecode(params.registration.authenticatorDataBase64Url);
    } catch {
      return { ok: false, refusalCode: 'malformed-authenticator-data', reason: 'authenticatorData is not valid base64url' };
    }
  } else {
    return { ok: false, refusalCode: 'malformed-attestation-object', reason: 'Missing attestationObject or authenticatorData' };
  }

  if (authData.byteLength < 37 + 18) {
    return { ok: false, refusalCode: 'malformed-authenticator-data', reason: 'authenticatorData too short for attested credential data' };
  }
  const expectedRpIdHash = sha256Bytes(params.expectedRpId);
  if (!constantTimeEqualBytes(authData.subarray(0, 32), expectedRpIdHash)) {
    return { ok: false, refusalCode: 'rp-id-hash-mismatch', reason: 'authenticatorData rpIdHash does not match RP ID' };
  }
  const flags = authData[32]!;
  const userPresent = (flags & 0x01) !== 0;
  const userVerified = (flags & 0x04) !== 0;
  const attestedCredDataIncluded = (flags & 0x40) !== 0;
  if (!userPresent) {
    return { ok: false, refusalCode: 'user-not-present', reason: 'WebAuthn UP (User Present) flag is not set' };
  }
  if ((params.requireUserVerification ?? true) && !userVerified) {
    return { ok: false, refusalCode: 'user-not-verified', reason: 'WebAuthn UV (User Verified) flag is required' };
  }
  if (!attestedCredDataIncluded) {
    return { ok: false, refusalCode: 'missing-attested-credential-data', reason: 'authenticatorData AT flag (0x40) is not set' };
  }

  const signCount = new DataView(authData.buffer, authData.byteOffset + 33, 4).getUint32(0, false);
  const aaguidBytes = authData.subarray(37, 53);
  const credIdLen = new DataView(authData.buffer, authData.byteOffset + 53, 2).getUint16(0, false);
  if (credIdLen === 0 || 55 + credIdLen >= authData.byteLength) {
    return { ok: false, refusalCode: 'malformed-authenticator-data', reason: 'Invalid attested credentialId length' };
  }
  const credIdBytes = authData.subarray(55, 55 + credIdLen);
  const coseOffset = 55 + credIdLen;

  let coseEnd: number;
  try {
    coseEnd = decodeCborPrefix(authData, coseOffset).nextOffset;
  } catch (err) {
    return { ok: false, refusalCode: 'malformed-cose-key', reason: err instanceof Error ? err.message : 'Invalid CBOR COSE key in authData' };
  }
  const coseSlice = authData.subarray(coseOffset, coseEnd);
  const decodedKey = decodeCosePublicKey(coseSlice);
  if (!decodedKey.ok) {
    return { ok: false, refusalCode: decodedKey.code, reason: decodedKey.reason };
  }

  return {
    ok: true,
    credentialId: base64UrlEncode(credIdBytes),
    publicKeyCoseBase64Url: base64UrlEncode(coseSlice),
    algorithm: decodedKey.key.algorithm,
    signCount,
    aaguidHex: Buffer.from(aaguidBytes).toString('hex'),
    attestationFormat,
    userVerified,
  };
}

export async function verifyWebAuthnAssertion(params: {
  readonly assertion: WebAuthnAssertionInput;
  readonly publicKeyCoseBase64Url: string;
  readonly expectedChallengeBase64Url: string;
  readonly expectedOrigin: string | readonly string[];
  readonly expectedRpId: string;
  readonly previousSignCount: number;
  readonly requireUserVerification?: boolean | undefined;
}): Promise<WebAuthnVerifyResult> {
  // 1. Decode COSE public key (ES256 P-256, EdDSA Ed25519, or RS256)
  let coseBytes: Uint8Array;
  try {
    coseBytes = base64UrlDecode(params.publicKeyCoseBase64Url);
  } catch {
    return { ok: false, refusalCode: 'malformed-cose-key', reason: 'Stored COSE public key is not valid base64url' };
  }
  const keyDecoded = decodeCosePublicKey(coseBytes);
  if (!keyDecoded.ok) {
    return { ok: false, refusalCode: keyDecoded.code, reason: keyDecoded.reason };
  }

  // 2. Decode and verify clientDataJSON
  let clientDataBytes: Uint8Array;
  let clientData: { type?: unknown; challenge?: unknown; origin?: unknown; crossOrigin?: unknown };
  try {
    clientDataBytes = base64UrlDecode(params.assertion.clientDataJSONBase64Url);
    const parsed: unknown = JSON.parse(new TextDecoder().decode(clientDataBytes));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, refusalCode: 'malformed-client-data', reason: 'clientDataJSON must decode to a JSON object' };
    }
    clientData = parsed as typeof clientData;
  } catch {
    return { ok: false, refusalCode: 'malformed-client-data', reason: 'clientDataJSON is not valid base64url JSON' };
  }
  if (clientData.type !== 'webauthn.get') {
    return { ok: false, refusalCode: 'wrong-client-data-type', reason: `Expected clientData.type "webauthn.get", got "${String(clientData.type)}"` };
  }
  if (typeof clientData.challenge !== 'string') {
    return { ok: false, refusalCode: 'challenge-mismatch', reason: 'clientData.challenge missing' };
  }
  const expectedChalBytes = new TextEncoder().encode(params.expectedChallengeBase64Url);
  const actualChalBytes = new TextEncoder().encode(clientData.challenge);
  if (!constantTimeEqualBytes(expectedChalBytes, actualChalBytes)) {
    return { ok: false, refusalCode: 'challenge-mismatch', reason: 'WebAuthn challenge mismatch' };
  }
  if (typeof clientData.origin !== 'string' || !originAllowed(clientData.origin, params.expectedOrigin)) {
    return { ok: false, refusalCode: 'origin-mismatch', reason: `Origin "${String(clientData.origin)}" is not allowed` };
  }
  if (clientData.crossOrigin === true || (clientData.crossOrigin !== undefined && clientData.crossOrigin !== false)) {
    return { ok: false, refusalCode: 'origin-mismatch', reason: 'Cross-origin WebAuthn assertion is not allowed' };
  }

  // 3. Decode and verify authenticatorData (>= 37 bytes: 32B rpIdHash | 1B flags | 4B BE signCount)
  let authData: Uint8Array;
  try {
    authData = base64UrlDecode(params.assertion.authenticatorDataBase64Url);
  } catch {
    return { ok: false, refusalCode: 'malformed-authenticator-data', reason: 'authenticatorData is not valid base64url' };
  }
  if (authData.byteLength < 37) {
    return { ok: false, refusalCode: 'malformed-authenticator-data', reason: 'authenticatorData shorter than 37 bytes' };
  }
  const expectedRpIdHash = sha256Bytes(params.expectedRpId);
  if (!constantTimeEqualBytes(authData.subarray(0, 32), expectedRpIdHash)) {
    return { ok: false, refusalCode: 'rp-id-hash-mismatch', reason: 'authenticatorData rpIdHash does not match RP ID' };
  }
  const flags = authData[32]!;
  const userPresent = (flags & 0x01) !== 0;
  const userVerified = (flags & 0x04) !== 0;
  if (!userPresent) {
    return { ok: false, refusalCode: 'user-not-present', reason: 'WebAuthn UP (User Present) flag is not set' };
  }
  if ((params.requireUserVerification ?? true) && !userVerified) {
    return { ok: false, refusalCode: 'user-not-verified', reason: 'WebAuthn UV (User Verified) flag is required' };
  }
  const signCount = new DataView(authData.buffer, authData.byteOffset + 33, 4).getUint32(0, false);

  // 4. Verify signature according to COSE algorithm
  let rawSigBytes: Uint8Array;
  try {
    rawSigBytes = base64UrlDecode(params.assertion.signatureBase64Url);
  } catch {
    return { ok: false, refusalCode: 'malformed-signature', reason: 'Signature is not valid base64url' };
  }

  const signedPayload = concatBytes(authData, sha256Bytes(clientDataBytes));
  let validSig = false;

  if (keyDecoded.key.algorithm === 'ES256') {
    const p1363 = derEcdsaToP1363(rawSigBytes);
    if (!p1363) {
      return { ok: false, refusalCode: 'malformed-signature', reason: 'Signature is not canonical ASN.1 DER ECDSA' };
    }
    try {
      const pubKey = await importP256EcdsaPublicKey(keyDecoded.key.rawPublicKey);
      validSig = await crypto.subtle.verify(
        { name: 'ECDSA', hash: 'SHA-256' },
        pubKey,
        toArrayBuffer(p1363),
        toArrayBuffer(signedPayload),
      );
    } catch {
      validSig = false;
    }
  } else if (keyDecoded.key.algorithm === 'EdDSA') {
    if (rawSigBytes.byteLength !== 64) {
      return { ok: false, refusalCode: 'malformed-signature', reason: 'Ed25519 signature must be 64 bytes' };
    }
    if (!isValidEd25519Point(keyDecoded.key.rawPublicKey)) {
      return { ok: false, refusalCode: 'malformed-cose-key', reason: 'COSE Ed25519 public key is not a valid canonical point on Ed25519' };
    }
    if (!isValidEd25519Point(rawSigBytes.subarray(0, 32))) {
      return { ok: false, refusalCode: 'malformed-signature', reason: 'Ed25519 signature R point is low-order or invalid' };
    }
    try {
      const pubKey = importEd25519PublicKey(keyDecoded.key.rawPublicKey);
      validSig = ed25519Verify(pubKey, signedPayload, rawSigBytes);
    } catch {
      validSig = false;
    }
  } else {
    // RS256
    if (rawSigBytes.byteLength < 256) {
      return { ok: false, refusalCode: 'malformed-signature', reason: 'RS256 signature too short' };
    }
    try {
      const rsaKey = await crypto.subtle.importKey(
        'jwk',
        {
          kty: 'RSA',
          alg: 'RS256',
          n: base64UrlEncode(keyDecoded.key.modulus),
          e: base64UrlEncode(keyDecoded.key.exponent),
          ext: true,
        },
        { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
        false,
        ['verify'],
      );
      validSig = await crypto.subtle.verify(
        { name: 'RSASSA-PKCS1-v1_5' },
        rsaKey,
        toArrayBuffer(rawSigBytes),
        toArrayBuffer(signedPayload),
      );
    } catch {
      validSig = false;
    }
  }

  if (!validSig) {
    return { ok: false, refusalCode: 'invalid-signature', reason: `WebAuthn ${keyDecoded.key.algorithm} signature verification failed` };
  }

  // 5. Sign-count clone regression check (when either side is > 0, new signCount must strictly increase)
  if ((params.previousSignCount > 0 || signCount > 0) && signCount <= params.previousSignCount) {
    return {
      ok: false,
      refusalCode: 'sign-count-regression',
      reason: `Authenticator signCount did not advance (${signCount} <= ${params.previousSignCount}); possible cloned credential`,
    };
  }

  return { ok: true, nextSignCount: signCount, userVerified };
}
