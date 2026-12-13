import {
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  sign as nodeSign,
  timingSafeEqual,
  verify as nodeVerify,
  type KeyObject,
} from 'node:crypto';

/**
 * Zero-knowledge E2EE Relay cryptographic primitives lifted from v3 `transport-core/src/relay/{crypto,identity}.ts`
 * plus X25519/Ed25519 & ChaCha20-Poly1305 AEAD and SAS verification code derivation.
 *
 * Default v3-compatible suite: Web Crypto (`crypto.subtle`) P-256 ECDH / ECDSA, HKDF-SHA-256,
 * AES-256-GCM, and self-certifying `rid_` IDs persisted under `GOODVIBES_RELAY_IDENTITY`.
 */

export const RELAY_IDENTITY_SECRET_KEY = 'GOODVIBES_RELAY_IDENTITY';

export type RelayCipherSuite = 'aes-256-gcm' | 'chacha20-poly1305';

export interface RelaySecretStorePort {
  get(key: string): string | undefined;
  set(key: string, value: string): void;
  delete(key: string): boolean;
}

export interface RelayIdentityKeyPair {
  readonly ecdhPrivateKey: CryptoKey;
  readonly ecdhPublicKey: CryptoKey;
  readonly ecdsaPrivateKey: CryptoKey;
  readonly ecdsaPublicKey: CryptoKey;
  readonly rawPublicKey: Uint8Array; // 65-byte uncompressed P-256 point (0x04 || X || Y)
  readonly publicKeyBase64Url: string;
  readonly rendezvousId: string;
  readonly x25519PrivateKey?: KeyObject | undefined;
  readonly x25519PublicKey?: KeyObject | undefined;
  readonly x25519RawPublicKey?: Uint8Array | undefined; // 32-byte X25519 raw pub
  readonly ed25519PrivateKey?: KeyObject | undefined;
  readonly ed25519PublicKey?: KeyObject | undefined;
  readonly ed25519RawPublicKey?: Uint8Array | undefined; // 32-byte Ed25519 raw pub
}

export interface SerializedRelayIdentity {
  readonly version: 1;
  readonly jwk: JsonWebKey;
  readonly x25519Pkcs8Base64Url?: string | undefined;
  readonly ed25519Pkcs8Base64Url?: string | undefined;
}

export interface RelayVerificationCode {
  readonly numericCode: string; // 6-digit SAS (000000..999999)
  readonly words: readonly [string, string, string, string];
  readonly hexFingerprint: string; // 16-hex-char uppercase grouped fingerprint
}

const SAS_WORDLIST: readonly string[] = [
  'acorn', 'amber', 'anchor', 'apple', 'atlas', 'aurora', 'badge', 'bamboo',
  'basalt', 'beacon', 'birch', 'blaze', 'breeze', 'brook', 'canyon', 'cedar',
  'cipher', 'citadel', 'clover', 'cobalt', 'comet', 'compass', 'copper', 'coral',
  'crane', 'crest', 'crystal', 'cypress', 'delta', 'dolphin', 'dune', 'echo',
  'elm', 'ember', 'emerald', 'falcon', 'fern', 'fjord', 'flint', 'forest',
  'frost', 'galaxy', 'garnet', 'geyser', 'glacier', 'granite', 'grove', 'harbor',
  'hazel', 'helium', 'horizon', 'indigo', 'island', 'ivory', 'jade', 'jasper',
  'juniper', 'kelp', 'kestrel', 'lagoon', 'lantern', 'larch', 'laurel', 'linen',
  'lotus', 'lunar', 'maple', 'marble', 'meadow', 'mercury', 'mesa', 'meteor',
  'mint', 'mirage', 'mist', 'monarch', 'moss', 'nebula', 'nectar', 'nimbus',
  'north', 'oak', 'oasis', 'obsidian', 'ocean', 'olive', 'onyx', 'opal',
  'orbit', 'orchid', 'osprey', 'otter', 'palace', 'palm', 'pebble', 'pelican',
  'pepper', 'petal', 'phoenix', 'pine', 'planet', 'plaza', 'polar', 'poplar',
  'prairie', 'prism', 'pulse', 'quartz', 'quiver', 'radiant', 'raven', 'reef',
  'ridge', 'river', 'robin', 'ruby', 'saffron', 'sage', 'salmon', 'sandal',
  'sapphire', 'saturn', 'scarlet', 'sequoia', 'shadow', 'shell', 'sierra', 'silver',
  'skyline', 'slate', 'solstice', 'sparrow', 'spruce', 'starling', 'stone', 'summit',
  'sunbeam', 'swift', 'sycamore', 'talon', 'tango', 'tempest', 'thistle', 'timber',
  'topaz', 'torrent', 'trident', 'tulip', 'tundra', 'umber', 'valley', 'velvet',
  'verbena', 'vesper', 'violet', 'voyager', 'walnut', 'wave', 'willow', 'zephyr',
  'zenith', 'zircon', 'alder', 'aspen', 'banyan', 'beryl', 'bison', 'bramble',
  'caldera', 'caribou', 'cascade', 'chamois', 'chisel', 'cirrus', 'citrine', 'condor',
  'cougar', 'crocus', 'curlew', 'dahlia', 'dipper', 'drake', 'egret', 'ermine',
  'fennel', 'finch', 'flicker', 'foxglove', 'gannet', 'gentian', 'gibbon', 'ginkgo',
  'goldfinch', 'goshawk', 'grebe', 'grouse', 'halcyon', 'hawthorn', 'heather', 'heron',
  'hickory', 'hoopoe', 'hyacinth', 'ibex', 'ibis', 'impala', 'ironwood', 'jacana',
  'jackal', 'jaguar', 'jaybird', 'kestrel2', 'kinglet', 'kiwi', 'kudu', 'lapwing',
  'larkspur', 'lemming', 'leopard', 'lilac', 'linnet', 'lizard', 'lobelia', 'lynx',
  'magpie', 'mallard', 'mandarin', 'mantis', 'marigold', 'marmot', 'marten', 'merlin',
  'mimosa', 'minnow', 'monal', 'mongoose', 'moorhen', 'mulberry', 'muskox', 'myrtle',
  'narwhal', 'nautilus', 'nettle', 'nightjar', 'nutmeg', 'ocelot', 'oleander', 'oriole',
  'oryx', 'oxalis', 'panther', 'papaya', 'parsley', 'peacock', 'peony', 'peregrine',
];

export function base64UrlEncode(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64url');
}

export function base64UrlDecode(str: string): Uint8Array {
  const clean = str.trim();
  if (clean.length % 4 === 1 || !/^[A-Za-z0-9_-]*$/.test(clean)) {
    throw new Error('Invalid base64url encoding');
  }
  const buf = Buffer.from(clean, 'base64url');
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

export function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

export function concatBytes(...parts: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

export function constantTimeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  return timingSafeEqual(a, b);
}

export function sha256Bytes(data: Uint8Array | string): Uint8Array {
  const buf = createHash('sha256').update(data).digest();
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

/**
 * Self-certifying rendezvous identifier derived solely from the daemon's 65-byte P-256 static public key:
 * `rid_<base64url(SHA-256("goodvibes-relay-rid-v1\n" || rawPub))>`
 */
export function deriveRendezvousId(rawPublicKey: Uint8Array): string {
  if (rawPublicKey.byteLength !== 65 || rawPublicKey[0] !== 0x04) {
    throw new Error('Invalid uncompressed P-256 public key (expected 65 bytes starting with 0x04)');
  }
  const prefix = new TextEncoder().encode('goodvibes-relay-rid-v1\n');
  const digest = sha256Bytes(concatBytes(prefix, rawPublicKey));
  return `rid_${base64UrlEncode(digest.subarray(0, 24))}`;
}

/**
 * Self-certifying rendezvous identifier for a 32-byte X25519 or Ed25519 public key.
 */
export function deriveX25519RendezvousId(rawPublicKey32: Uint8Array): string {
  if (rawPublicKey32.byteLength !== 32) {
    throw new Error('Invalid raw 32-byte Curve25519 public key');
  }
  const prefix = new TextEncoder().encode('goodvibes-relay-x25519-rid-v1\n');
  const digest = sha256Bytes(concatBytes(prefix, rawPublicKey32));
  return `rid_${base64UrlEncode(digest.subarray(0, 24))}`;
}

/**
 * Derive a deterministic Short Authentication String (SAS) from a handshake transcript hash
 * with strict domain separation (`goodvibes-relay-sas-v1\n`) for out-of-band MITM verification.
 */
export function deriveRelayVerificationCode(transcriptHash: Uint8Array): RelayVerificationCode {
  if (transcriptHash.byteLength < 16) {
    throw new Error('Transcript hash must be at least 16 bytes');
  }
  const digest = sha256Bytes(concatBytes(new TextEncoder().encode('goodvibes-relay-sas-v1\n'), transcriptHash));
  const view = new DataView(digest.buffer, digest.byteOffset, digest.byteLength);
  const num = view.getUint32(0, false) % 1_000_000;
  const numericCode = String(num).padStart(6, '0');
  const words: [string, string, string, string] = [
    SAS_WORDLIST[digest[4]! % SAS_WORDLIST.length]!,
    SAS_WORDLIST[digest[5]! % SAS_WORDLIST.length]!,
    SAS_WORDLIST[digest[6]! % SAS_WORDLIST.length]!,
    SAS_WORDLIST[digest[7]! % SAS_WORDLIST.length]!,
  ];
  const hexRaw = Buffer.from(digest.subarray(8, 16)).toString('hex').toUpperCase();
  const hexFingerprint = `${hexRaw.slice(0, 4)}-${hexRaw.slice(4, 8)}-${hexRaw.slice(8, 12)}-${hexRaw.slice(12, 16)}`;
  return { numericCode, words, hexFingerprint };
}

export async function generateP256EcdhKeyPair(): Promise<{ readonly privateKey: CryptoKey; readonly publicKey: CryptoKey; readonly rawPublicKey: Uint8Array }> {
  const kp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
  return { privateKey: kp.privateKey, publicKey: kp.publicKey, rawPublicKey: raw };
}

export async function importP256EcdhPublicKey(rawPublicKey: Uint8Array): Promise<CryptoKey> {
  if (rawPublicKey.byteLength !== 65 || rawPublicKey[0] !== 0x04) {
    throw new Error('Invalid raw P-256 public key');
  }
  return crypto.subtle.importKey('raw', toArrayBuffer(rawPublicKey), { name: 'ECDH', namedCurve: 'P-256' }, true, []);
}

export async function importP256EcdsaPublicKey(rawPublicKey: Uint8Array): Promise<CryptoKey> {
  if (rawPublicKey.byteLength !== 65 || rawPublicKey[0] !== 0x04) {
    throw new Error('Invalid raw P-256 public key');
  }
  return crypto.subtle.importKey('raw', toArrayBuffer(rawPublicKey), { name: 'ECDSA', namedCurve: 'P-256' }, true, ['verify']);
}

export async function ecdhSharedSecret(privateKey: CryptoKey, peerPublicKey: CryptoKey): Promise<Uint8Array> {
  const bits = await crypto.subtle.deriveBits({ name: 'ECDH', public: peerPublicKey }, privateKey, 256);
  return new Uint8Array(bits);
}

// ─── X25519 & Ed25519 Primitives ─────────────────────────────────────────────

const X25519_SPKI_PREFIX = new Uint8Array([0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x03, 0x21, 0x00]);
const ED25519_SPKI_PREFIX = new Uint8Array([0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00]);

export function generateX25519KeyPair(): {
  readonly privateKey: KeyObject;
  readonly publicKey: KeyObject;
  readonly rawPublicKey: Uint8Array;
  readonly pkcs8Base64Url: string;
} {
  const kp = generateKeyPairSync('x25519');
  const spki = kp.publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  const rawPublicKey = new Uint8Array(spki.subarray(spki.length - 32));
  const pkcs8 = kp.privateKey.export({ type: 'pkcs8', format: 'der' }) as Buffer;
  return {
    privateKey: kp.privateKey,
    publicKey: kp.publicKey,
    rawPublicKey,
    pkcs8Base64Url: base64UrlEncode(new Uint8Array(pkcs8.buffer, pkcs8.byteOffset, pkcs8.byteLength)),
  };
}

export function importX25519PublicKey(rawPublicKey32: Uint8Array): KeyObject {
  if (rawPublicKey32.byteLength !== 32) {
    throw new Error('Invalid raw X25519 public key (expected 32 bytes)');
  }
  const spki = Buffer.from(concatBytes(X25519_SPKI_PREFIX, rawPublicKey32));
  return createPublicKey({ key: spki, format: 'der', type: 'spki' });
}

function extractRawX25519PublicKey(publicKey: KeyObject): Uint8Array | null {
  try {
    if (publicKey.asymmetricKeyType !== 'x25519') return null;
    const spki = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
    if (spki.byteLength !== X25519_SPKI_PREFIX.byteLength + 32) return null;
    for (let i = 0; i < X25519_SPKI_PREFIX.byteLength; i += 1) {
      if (spki[i] !== X25519_SPKI_PREFIX[i]) return null;
    }
    return new Uint8Array(spki.subarray(X25519_SPKI_PREFIX.byteLength));
  } catch {
    return null;
  }
}

export function importX25519PrivateKeyFromPkcs8(pkcs8Base64Url: string): {
  readonly privateKey: KeyObject;
  readonly publicKey: KeyObject;
  readonly rawPublicKey: Uint8Array;
} {
  const der = Buffer.from(base64UrlDecode(pkcs8Base64Url));
  const privateKey = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
  if (privateKey.asymmetricKeyType !== 'x25519') {
    throw new Error('Invalid X25519 PKCS#8 private key');
  }
  const publicKey = createPublicKey(privateKey);
  const rawPublicKey = extractRawX25519PublicKey(publicKey);
  if (!rawPublicKey) {
    throw new Error('Invalid X25519 public key derived from PKCS#8');
  }
  let nonZero = 0;
  for (let i = 0; i < rawPublicKey.byteLength; i += 1) nonZero |= rawPublicKey[i]!;
  if (nonZero === 0) {
    throw new Error('Invalid X25519 public key derived from PKCS#8 (all-zero key rejected)');
  }
  return { privateKey, publicKey, rawPublicKey };
}

export function x25519SharedSecret(privateKey: KeyObject, peerPublicKey: KeyObject): Uint8Array {
  const secret = diffieHellman({ privateKey, publicKey: peerPublicKey });
  // Reject all-zero low-order shared secret per RFC 7748 §6.1
  let nonZero = 0;
  for (let i = 0; i < secret.length; i += 1) nonZero |= secret[i]!;
  if (nonZero === 0) {
    throw new Error('Invalid X25519 shared secret (low-order peer public key rejected)');
  }
  return new Uint8Array(secret.buffer, secret.byteOffset, secret.byteLength);
}

export function generateEd25519KeyPair(): {
  readonly privateKey: KeyObject;
  readonly publicKey: KeyObject;
  readonly rawPublicKey: Uint8Array;
  readonly pkcs8Base64Url: string;
} {
  const kp = generateKeyPairSync('ed25519');
  const spki = kp.publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  const rawPublicKey = new Uint8Array(spki.subarray(spki.length - 32));
  const pkcs8 = kp.privateKey.export({ type: 'pkcs8', format: 'der' }) as Buffer;
  return {
    privateKey: kp.privateKey,
    publicKey: kp.publicKey,
    rawPublicKey,
    pkcs8Base64Url: base64UrlEncode(new Uint8Array(pkcs8.buffer, pkcs8.byteOffset, pkcs8.byteLength)),
  };
}

const ED25519_P = (1n << 255n) - 19n;
const ED25519_D = 37095705934669439343138083508754565189542113879843219016388785533085940283555n;
const ED25519_SQRT_M1 = 19681161376707505956807079304988542015446066515923890162744021073123829784752n;
const ED25519_ORDER8_Y = 55188659117513257062467267217118295137698188065244968500265048394206261417927n;

function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
  let result = 1n;
  let b = ((base % mod) + mod) % mod;
  let e = exp;
  while (e > 0n) {
    if ((e & 1n) === 1n) result = (result * b) % mod;
    b = (b * b) % mod;
    e >>= 1n;
  }
  return result;
}

/**
 * Validate a 32-byte compressed Ed25519 point per RFC 8032 §5.1.3 with strict small-subgroup
 * torsion rejection (rejects non-canonical `y >= p`, off-curve points, non-canonical `x=0` sign bit,
 * and all 8 low-order torsion points of orders 1, 2, 4, and 8).
 */
export function isValidEd25519Point(raw32: Uint8Array): boolean {
  if (raw32.byteLength !== 32) return false;
  const signBit = (raw32[31]! & 0x80) !== 0;
  let y = 0n;
  for (let i = 31; i >= 0; i -= 1) {
    const byte = i === 31 ? (raw32[i]! & 0x7f) : raw32[i]!;
    y = (y << 8n) | BigInt(byte);
  }
  if (y >= ED25519_P) return false;
  // Reject identity and all small-subgroup torsion points (orders 1, 2, 4, and 8)
  if (
    y === 0n
    || y === 1n
    || y === ED25519_P - 1n
    || y === ED25519_ORDER8_Y
    || y === ED25519_P - ED25519_ORDER8_Y
  ) {
    return false;
  }
  const y2 = (y * y) % ED25519_P;
  const u = (y2 - 1n + ED25519_P) % ED25519_P;
  const v = (ED25519_D * y2 + 1n) % ED25519_P;
  const v3 = ((v * v) % ED25519_P) * v % ED25519_P;
  const v7 = ((v3 * v3) % ED25519_P) * v % ED25519_P;
  let x = ((u * v3) % ED25519_P) * modPow((u * v7) % ED25519_P, (ED25519_P - 5n) >> 3n, ED25519_P) % ED25519_P;
  const vx2 = (v * ((x * x) % ED25519_P)) % ED25519_P;
  if (vx2 !== u) {
    if (vx2 === (ED25519_P - u) % ED25519_P) {
      x = (x * ED25519_SQRT_M1) % ED25519_P;
    } else {
      return false;
    }
  }
  if (x === 0n && signBit) return false;
  return true;
}

function extractRawEd25519PublicKey(publicKey: KeyObject): Uint8Array | null {
  try {
    if (publicKey.asymmetricKeyType !== 'ed25519') return null;
    const spki = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
    if (spki.byteLength !== ED25519_SPKI_PREFIX.byteLength + 32) return null;
    for (let i = 0; i < ED25519_SPKI_PREFIX.byteLength; i += 1) {
      if (spki[i] !== ED25519_SPKI_PREFIX[i]) return null;
    }
    return new Uint8Array(spki.subarray(ED25519_SPKI_PREFIX.byteLength));
  } catch {
    return null;
  }
}

export function importEd25519PublicKey(rawPublicKey32: Uint8Array): KeyObject {
  if (rawPublicKey32.byteLength !== 32) {
    throw new Error('Invalid raw Ed25519 public key (expected 32 bytes)');
  }
  if (!isValidEd25519Point(rawPublicKey32)) {
    throw new Error('Invalid raw Ed25519 public key (non-canonical or small-order torsion point rejected)');
  }
  const spki = Buffer.from(concatBytes(ED25519_SPKI_PREFIX, rawPublicKey32));
  return createPublicKey({ key: spki, format: 'der', type: 'spki' });
}

export function importEd25519PrivateKeyFromPkcs8(pkcs8Base64Url: string): {
  readonly privateKey: KeyObject;
  readonly publicKey: KeyObject;
  readonly rawPublicKey: Uint8Array;
} {
  const der = Buffer.from(base64UrlDecode(pkcs8Base64Url));
  const privateKey = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
  if (privateKey.asymmetricKeyType !== 'ed25519') {
    throw new Error('Invalid Ed25519 PKCS#8 private key');
  }
  const publicKey = createPublicKey(privateKey);
  const rawPublicKey = extractRawEd25519PublicKey(publicKey);
  if (!rawPublicKey || !isValidEd25519Point(rawPublicKey)) {
    throw new Error('Invalid Ed25519 public key derived from PKCS#8');
  }
  return { privateKey, publicKey, rawPublicKey };
}

export function ed25519Sign(privateKey: KeyObject, data: Uint8Array): Uint8Array {
  const sig = nodeSign(null, Buffer.from(data.buffer, data.byteOffset, data.byteLength), privateKey);
  return new Uint8Array(sig.buffer, sig.byteOffset, sig.byteLength);
}

export function ed25519Verify(publicKey: KeyObject, data: Uint8Array, signature: Uint8Array): boolean {
  if (signature.byteLength !== 64) return false;
  if (!isValidEd25519Point(signature.subarray(0, 32))) return false;
  const rawPub = extractRawEd25519PublicKey(publicKey);
  if (!rawPub || !isValidEd25519Point(rawPub)) return false;
  try {
    return nodeVerify(
      null,
      Buffer.from(data.buffer, data.byteOffset, data.byteLength),
      publicKey,
      Buffer.from(signature.buffer, signature.byteOffset, signature.byteLength),
    );
  } catch {
    return false;
  }
}

// ─── HKDF & AEAD (AES-256-GCM + ChaCha20-Poly1305) ───────────────────────────

export async function hkdfSha256(ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, lengthBytes: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', toArrayBuffer(ikm), 'HKDF', false, ['deriveBits']);
  const derived = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: toArrayBuffer(salt), info: toArrayBuffer(info) },
    key,
    lengthBytes * 8,
  );
  return new Uint8Array(derived);
}

export async function importAesGcmKey(rawKey32: Uint8Array): Promise<CryptoKey> {
  if (rawKey32.byteLength !== 32) throw new Error('AES-256-GCM key must be 32 bytes');
  return crypto.subtle.importKey('raw', toArrayBuffer(rawKey32), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

export async function aesGcmEncrypt(
  key: CryptoKey,
  nonce12: Uint8Array,
  plaintext: Uint8Array,
  aad?: Uint8Array,
): Promise<Uint8Array> {
  if (nonce12.byteLength !== 12) throw new Error('AES-GCM nonce must be 12 bytes');
  const params: AesGcmParams = aad
    ? { name: 'AES-GCM', iv: toArrayBuffer(nonce12), additionalData: toArrayBuffer(aad), tagLength: 128 }
    : { name: 'AES-GCM', iv: toArrayBuffer(nonce12), tagLength: 128 };
  const ct = await crypto.subtle.encrypt(params, key, toArrayBuffer(plaintext));
  return new Uint8Array(ct);
}

export async function aesGcmDecrypt(
  key: CryptoKey,
  nonce12: Uint8Array,
  ciphertext: Uint8Array,
  aad?: Uint8Array,
): Promise<Uint8Array> {
  if (nonce12.byteLength !== 12) throw new Error('AES-GCM nonce must be 12 bytes');
  const params: AesGcmParams = aad
    ? { name: 'AES-GCM', iv: toArrayBuffer(nonce12), additionalData: toArrayBuffer(aad), tagLength: 128 }
    : { name: 'AES-GCM', iv: toArrayBuffer(nonce12), tagLength: 128 };
  const pt = await crypto.subtle.decrypt(params, key, toArrayBuffer(ciphertext));
  return new Uint8Array(pt);
}

// ─── Pure RFC 8439 ChaCha20-Poly1305 AEAD (runtime-neutral across Bun/Node/browsers) ─

const CHACHA20_CONSTANTS = [0x61707865, 0x3320646e, 0x79622d32, 0x6b206574] as const;
const POLY1305_P = (1n << 130n) - 5n;
const POLY1305_R_CLAMP = 0x0ffffffc_0ffffffc_0ffffffc_0fffffffn;
const POLY1305_MASK128 = (1n << 128n) - 1n;

function rotl32(v: number, n: number): number {
  return ((v << n) | (v >>> (32 - n))) >>> 0;
}

function quarterRound(s: Uint32Array, a: number, b: number, c: number, d: number): void {
  s[a] = (s[a]! + s[b]!) >>> 0; s[d] = rotl32(s[d]! ^ s[a]!, 16);
  s[c] = (s[c]! + s[d]!) >>> 0; s[b] = rotl32(s[b]! ^ s[c]!, 12);
  s[a] = (s[a]! + s[b]!) >>> 0; s[d] = rotl32(s[d]! ^ s[a]!, 8);
  s[c] = (s[c]! + s[d]!) >>> 0; s[b] = rotl32(s[b]! ^ s[c]!, 7);
}

function chacha20Block(key32: Uint8Array, counter: number, nonce12: Uint8Array): Uint8Array {
  const keyView = new DataView(key32.buffer, key32.byteOffset, 32);
  const nonceView = new DataView(nonce12.buffer, nonce12.byteOffset, 12);
  const init = new Uint32Array(16);
  init[0] = CHACHA20_CONSTANTS[0];
  init[1] = CHACHA20_CONSTANTS[1];
  init[2] = CHACHA20_CONSTANTS[2];
  init[3] = CHACHA20_CONSTANTS[3];
  for (let i = 0; i < 8; i += 1) init[4 + i] = keyView.getUint32(i * 4, true);
  init[12] = counter >>> 0;
  init[13] = nonceView.getUint32(0, true);
  init[14] = nonceView.getUint32(4, true);
  init[15] = nonceView.getUint32(8, true);

  const state = new Uint32Array(init);
  for (let i = 0; i < 10; i += 1) {
    quarterRound(state, 0, 4, 8, 12);
    quarterRound(state, 1, 5, 9, 13);
    quarterRound(state, 2, 6, 10, 14);
    quarterRound(state, 3, 7, 11, 15);
    quarterRound(state, 0, 5, 10, 15);
    quarterRound(state, 1, 6, 11, 12);
    quarterRound(state, 2, 7, 8, 13);
    quarterRound(state, 3, 4, 9, 14);
  }
  const out = new Uint8Array(64);
  const outView = new DataView(out.buffer);
  for (let i = 0; i < 16; i += 1) {
    outView.setUint32(i * 4, (state[i]! + init[i]!) >>> 0, true);
  }
  return out;
}

function chacha20Xor(key32: Uint8Array, counterStart: number, nonce12: Uint8Array, input: Uint8Array): Uint8Array {
  const out = new Uint8Array(input.byteLength);
  let blockCounter = counterStart;
  for (let offset = 0; offset < input.byteLength; offset += 64) {
    const ks = chacha20Block(key32, blockCounter, nonce12);
    blockCounter = (blockCounter + 1) >>> 0;
    const len = Math.min(64, input.byteLength - offset);
    for (let i = 0; i < len; i += 1) {
      out[offset + i] = input[offset + i]! ^ ks[i]!;
    }
  }
  return out;
}

function leBytesToBigInt(bytes: Uint8Array): bigint {
  let acc = 0n;
  for (let i = bytes.byteLength - 1; i >= 0; i -= 1) {
    acc = (acc << 8n) | BigInt(bytes[i]!);
  }
  return acc;
}

function poly1305Tag(otk32: Uint8Array, macData: Uint8Array): Uint8Array {
  const r = leBytesToBigInt(otk32.subarray(0, 16)) & POLY1305_R_CLAMP;
  const s = leBytesToBigInt(otk32.subarray(16, 32));
  let acc = 0n;
  for (let offset = 0; offset < macData.byteLength; offset += 16) {
    const chunk = macData.subarray(offset, Math.min(macData.byteLength, offset + 16));
    const n = leBytesToBigInt(chunk) | (1n << BigInt(8 * chunk.byteLength));
    acc = ((acc + n) * r) % POLY1305_P;
  }
  const tagVal = (acc + s) & POLY1305_MASK128;
  const tag = new Uint8Array(16);
  let cur = tagVal;
  for (let i = 0; i < 16; i += 1) {
    tag[i] = Number(cur & 0xffn);
    cur >>= 8n;
  }
  return tag;
}

function buildPoly1305AeadInput(aad: Uint8Array, ciphertext: Uint8Array): Uint8Array {
  const aadPad = (16 - (aad.byteLength % 16)) % 16;
  const ctPad = (16 - (ciphertext.byteLength % 16)) % 16;
  const out = new Uint8Array(aad.byteLength + aadPad + ciphertext.byteLength + ctPad + 16);
  let pos = 0;
  out.set(aad, pos);
  pos += aad.byteLength + aadPad;
  out.set(ciphertext, pos);
  pos += ciphertext.byteLength + ctPad;
  const view = new DataView(out.buffer);
  view.setBigUint64(pos, BigInt(aad.byteLength), true);
  view.setBigUint64(pos + 8, BigInt(ciphertext.byteLength), true);
  return out;
}

export function chacha20Poly1305Encrypt(
  rawKey32: Uint8Array,
  nonce12: Uint8Array,
  plaintext: Uint8Array,
  aad?: Uint8Array,
): Uint8Array {
  if (rawKey32.byteLength !== 32) throw new Error('ChaCha20-Poly1305 key must be 32 bytes');
  if (nonce12.byteLength !== 12) throw new Error('ChaCha20-Poly1305 nonce must be 12 bytes');
  const otk = chacha20Block(rawKey32, 0, nonce12).subarray(0, 32);
  const ct = chacha20Xor(rawKey32, 1, nonce12, plaintext);
  const macInput = buildPoly1305AeadInput(aad ?? new Uint8Array(0), ct);
  const tag = poly1305Tag(otk, macInput);
  return concatBytes(ct, tag);
}

export function chacha20Poly1305Decrypt(
  rawKey32: Uint8Array,
  nonce12: Uint8Array,
  ciphertextWithTag: Uint8Array,
  aad?: Uint8Array,
): Uint8Array {
  if (rawKey32.byteLength !== 32) throw new Error('ChaCha20-Poly1305 key must be 32 bytes');
  if (nonce12.byteLength !== 12) throw new Error('ChaCha20-Poly1305 nonce must be 12 bytes');
  if (ciphertextWithTag.byteLength < 16) throw new Error('Truncated ChaCha20-Poly1305 ciphertext');
  const ct = ciphertextWithTag.subarray(0, ciphertextWithTag.byteLength - 16);
  const providedTag = ciphertextWithTag.subarray(ciphertextWithTag.byteLength - 16);
  const otk = chacha20Block(rawKey32, 0, nonce12).subarray(0, 32);
  const macInput = buildPoly1305AeadInput(aad ?? new Uint8Array(0), ct);
  const expectedTag = poly1305Tag(otk, macInput);
  if (!constantTimeEqualBytes(expectedTag, providedTag)) {
    throw new Error('ChaCha20-Poly1305 authentication tag mismatch');
  }
  return chacha20Xor(rawKey32, 1, nonce12, ct);
}

// ─── Persistent Daemon Identity ──────────────────────────────────────────────

export async function importRelayIdentityFromJwk(
  jwk: JsonWebKey,
  extra?: { readonly x25519Pkcs8Base64Url?: string | undefined; readonly ed25519Pkcs8Base64Url?: string | undefined },
): Promise<RelayIdentityKeyPair> {
  if (jwk.kty !== 'EC' || jwk.crv !== 'P-256' || !jwk.d || !jwk.x || !jwk.y) {
    throw new Error('Invalid P-256 relay identity JWK');
  }
  const cleanPrivate: JsonWebKey = { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, d: jwk.d, ext: true };
  const cleanPublic: JsonWebKey = { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, ext: true };
  const [ecdhPrivateKey, ecdhPublicKey, ecdsaPrivateKey, ecdsaPublicKey] = await Promise.all([
    crypto.subtle.importKey('jwk', cleanPrivate, { name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']),
    crypto.subtle.importKey('jwk', cleanPublic, { name: 'ECDH', namedCurve: 'P-256' }, true, []),
    crypto.subtle.importKey('jwk', cleanPrivate, { name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']),
    crypto.subtle.importKey('jwk', cleanPublic, { name: 'ECDSA', namedCurve: 'P-256' }, true, ['verify']),
  ]);
  const rawPublicKey = new Uint8Array(await crypto.subtle.exportKey('raw', ecdhPublicKey));
  const x25519 = extra?.x25519Pkcs8Base64Url ? importX25519PrivateKeyFromPkcs8(extra.x25519Pkcs8Base64Url) : undefined;
  const ed25519 = extra?.ed25519Pkcs8Base64Url ? importEd25519PrivateKeyFromPkcs8(extra.ed25519Pkcs8Base64Url) : undefined;
  return {
    ecdhPrivateKey,
    ecdhPublicKey,
    ecdsaPrivateKey,
    ecdsaPublicKey,
    rawPublicKey,
    publicKeyBase64Url: base64UrlEncode(rawPublicKey),
    rendezvousId: deriveRendezvousId(rawPublicKey),
    ...(x25519 ? {
      x25519PrivateKey: x25519.privateKey,
      x25519PublicKey: x25519.publicKey,
      x25519RawPublicKey: x25519.rawPublicKey,
    } : {}),
    ...(ed25519 ? {
      ed25519PrivateKey: ed25519.privateKey,
      ed25519PublicKey: ed25519.publicKey,
      ed25519RawPublicKey: ed25519.rawPublicKey,
    } : {}),
  };
}

export async function generateRelayIdentity(): Promise<{ readonly identity: RelayIdentityKeyPair; readonly serialized: SerializedRelayIdentity }> {
  const kp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const jwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
  const x25519 = generateX25519KeyPair();
  const ed25519 = generateEd25519KeyPair();
  const serialized: SerializedRelayIdentity = {
    version: 1,
    jwk,
    x25519Pkcs8Base64Url: x25519.pkcs8Base64Url,
    ed25519Pkcs8Base64Url: ed25519.pkcs8Base64Url,
  };
  const identity = await importRelayIdentityFromJwk(jwk, {
    x25519Pkcs8Base64Url: x25519.pkcs8Base64Url,
    ed25519Pkcs8Base64Url: ed25519.pkcs8Base64Url,
  });
  return { identity, serialized };
}

/**
 * Persistent daemon relay identity store backed by the encrypted secret store (`GOODVIBES_RELAY_IDENTITY`).
 */
export class RelayIdentityStore {
  private cached: RelayIdentityKeyPair | null = null;
  private pendingPromise: Promise<RelayIdentityKeyPair> | null = null;
  private rotatingPromise: Promise<RelayIdentityKeyPair> | null = null;
  private generation = 0;

  constructor(private readonly secretStore?: RelaySecretStorePort) {}

  async getOrCreate(): Promise<RelayIdentityKeyPair> {
    if (this.cached) return this.cached;
    if (this.rotatingPromise) return this.rotatingPromise;
    if (this.pendingPromise) return this.pendingPromise;
    const myGen = this.generation;
    const run = (async (): Promise<RelayIdentityKeyPair> => {
      const raw = this.secretStore?.get(RELAY_IDENTITY_SECRET_KEY);
      if (raw !== undefined) {
        let parsed: SerializedRelayIdentity;
        try {
          parsed = JSON.parse(raw) as SerializedRelayIdentity;
        } catch (err) {
          throw new Error(`Corrupt persisted relay identity in secret store: ${err instanceof Error ? err.message : String(err)}`);
        }
        if (parsed?.version !== 1 || !parsed.jwk) {
          throw new Error('Invalid persisted relay identity schema in secret store');
        }
        const loaded = await importRelayIdentityFromJwk(parsed.jwk, {
          x25519Pkcs8Base64Url: parsed.x25519Pkcs8Base64Url,
          ed25519Pkcs8Base64Url: parsed.ed25519Pkcs8Base64Url,
        });
        if (myGen !== this.generation) {
          return this.cached ?? (this.rotatingPromise ? await this.rotatingPromise : this.getOrCreate());
        }
        this.cached = loaded;
        return loaded;
      }
      const { identity, serialized } = await generateRelayIdentity();
      if (myGen !== this.generation) {
        return this.cached ?? (this.rotatingPromise ? await this.rotatingPromise : this.getOrCreate());
      }
      this.secretStore?.set('GOODVIBES_RELAY_IDENTITY', JSON.stringify(serialized));
      this.cached = identity;
      return identity;
    })();
    this.pendingPromise = run;
    try {
      return await run;
    } finally {
      if (this.pendingPromise === run) {
        this.pendingPromise = null;
      }
    }
  }

  async rotate(): Promise<RelayIdentityKeyPair> {
    const myGen = ++this.generation;
    this.cached = null;
    this.pendingPromise = null;
    let run!: Promise<RelayIdentityKeyPair>;
    run = (async (): Promise<RelayIdentityKeyPair> => {
      const { identity, serialized } = await generateRelayIdentity();
      if (myGen !== this.generation) {
        return this.cached ?? (this.rotatingPromise && this.rotatingPromise !== run ? await this.rotatingPromise : this.getOrCreate());
      }
      this.secretStore?.set('GOODVIBES_RELAY_IDENTITY', JSON.stringify(serialized));
      this.cached = identity;
      return identity;
    })();
    this.rotatingPromise = run;
    try {
      return await run;
    } finally {
      if (this.rotatingPromise === run) {
        this.rotatingPromise = null;
      }
    }
  }

  clearCache(): void {
    this.generation += 1;
    this.cached = null;
    this.pendingPromise = null;
    this.rotatingPromise = null;
  }
}
