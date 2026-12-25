/**
 * Canonical runtime-neutral cryptographic primitives for the GoodVibes Zero-Knowledge E2EE Relay.
 *
 * Pure TypeScript + Web Crypto API (`crypto.subtle` / `crypto.getRandomValues`) with ZERO Node-only
 * or Bun-only imports so browser (`apps/web`), Tauri desktop, CLI, and daemon (`mod-remote-access`)
 * share one identical implementation with zero cipher-suite drift.
 */

export const RELAY_IDENTITY_SECRET_KEY = 'GOODVIBES_RELAY_IDENTITY';

export type RelayCipherSuite = 'aes-256-gcm' | 'chacha20-poly1305';
export type RelayKeyAgreement = 'p256' | 'x25519';

export function isRelayCipherSuite(value: unknown): value is RelayCipherSuite {
  return value === 'aes-256-gcm' || value === 'chacha20-poly1305';
}

export function isRelayKeyAgreement(value: unknown): value is RelayKeyAgreement {
  return value === 'p256' || value === 'x25519';
}

export interface RelaySecretStorePort {
  get(key: string): string | undefined;
  set(key: string, value: string): void;
  delete(key: string): boolean;
}

export interface RelayVerificationCode {
  readonly numericCode: string; // 6-digit SAS (000000..999999)
  readonly words: readonly [string, string, string, string];
  readonly hexFingerprint: string; // 16-hex-char uppercase grouped fingerprint
}

const textEncoder = new TextEncoder();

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
  'jackal', 'jaguar', 'jaybird', 'kingfisher', 'kinglet', 'kiwi', 'kudu', 'lapwing',
  'larkspur', 'lemming', 'leopard', 'lilac', 'linnet', 'lizard', 'lobelia', 'lynx',
  'magpie', 'mallard', 'mandarin', 'mantis', 'marigold', 'marmot', 'marten', 'merlin',
  'mimosa', 'minnow', 'monal', 'mongoose', 'moorhen', 'mulberry', 'muskox', 'myrtle',
  'narwhal', 'nautilus', 'nettle', 'nightjar', 'nutmeg', 'ocelot', 'oleander', 'oriole',
  'oryx', 'oxalis', 'panther', 'papaya', 'parsley', 'peacock', 'peony', 'peregrine',
];

// ─── Pure Binary & Encoding Utilities ────────────────────────────────────────

/** Not there in older browsers. It is much faster, and the service answers nobody else while it writes out a large answer. */
type WithToBase64 = Uint8Array & {
  readonly toBase64?: ((options: { readonly alphabet: 'base64url'; readonly omitPadding: true }) => string) | undefined;
};

export function base64UrlEncode(bytes: Uint8Array): string {
  const { toBase64 } = bytes as WithToBase64;
  if (toBase64) return toBase64.call(bytes, { alphabet: 'base64url', omitPadding: true });
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(bytes.byteLength, i + chunkSize));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function base64UrlDecode(str: string): Uint8Array {
  const clean = str.trim();
  if (clean.length % 4 === 1 || !/^[A-Za-z0-9_-]*$/.test(clean)) {
    throw new Error('Invalid base64url encoding');
  }
  const padded = clean.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (clean.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.byteLength; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim().toLowerCase();
  if (clean.length % 2 !== 0 || !/^[0-9a-f]*$/.test(clean)) {
    throw new Error('Invalid hex string');
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.byteLength; i += 1) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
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
  let diff = 0;
  for (let i = 0; i < a.byteLength; i += 1) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

// ─── Pure FIPS 180-4 SHA-256 (synchronous & runtime-neutral) ─────────────────

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr32(x: number, n: number): number {
  return ((x >>> n) | (x << (32 - n))) >>> 0;
}

export function sha256Bytes(data: Uint8Array | string): Uint8Array {
  const input = typeof data === 'string' ? textEncoder.encode(data) : data;
  const bitLen = BigInt(input.byteLength) * 8n;
  const paddedLen = Math.ceil((input.byteLength + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(input, 0);
  buf[input.byteLength] = 0x80;
  const view = new DataView(buf.buffer);
  view.setBigUint64(paddedLen - 8, bitLen, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const w15 = w[i - 15]!;
      const w2 = w[i - 2]!;
      const s0 = rotr32(w15, 7) ^ rotr32(w15, 18) ^ (w15 >>> 3);
      const s1 = rotr32(w2, 17) ^ rotr32(w2, 19) ^ (w2 >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const s1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const s0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, h0, false);
  outView.setUint32(4, h1, false);
  outView.setUint32(8, h2, false);
  outView.setUint32(12, h3, false);
  outView.setUint32(16, h4, false);
  outView.setUint32(20, h5, false);
  outView.setUint32(24, h6, false);
  outView.setUint32(28, h7, false);
  return out;
}

// ─── Self-Certifying Rendezvous IDs & SAS Verification Codes ─────────────────

/**
 * Self-certifying rendezvous identifier derived solely from the daemon's 65-byte P-256 static public key:
 * `rid_<base64url(SHA-256("goodvibes-relay-rid-v1\n" || rawPub)[0..24])>`
 */
export function deriveRendezvousId(rawPublicKey: Uint8Array): string {
  if (rawPublicKey.byteLength !== 65 || rawPublicKey[0] !== 0x04) {
    throw new Error('Invalid uncompressed P-256 public key (expected 65 bytes starting with 0x04)');
  }
  const prefix = textEncoder.encode('goodvibes-relay-rid-v1\n');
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
  const prefix = textEncoder.encode('goodvibes-relay-x25519-rid-v1\n');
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
  const digest = sha256Bytes(concatBytes(textEncoder.encode('goodvibes-relay-sas-v1\n'), transcriptHash));
  const view = new DataView(digest.buffer, digest.byteOffset, digest.byteLength);
  const num = view.getUint32(0, false) % 1_000_000;
  const numericCode = String(num).padStart(6, '0');
  const words: [string, string, string, string] = [
    SAS_WORDLIST[digest[4]! % SAS_WORDLIST.length]!,
    SAS_WORDLIST[digest[5]! % SAS_WORDLIST.length]!,
    SAS_WORDLIST[digest[6]! % SAS_WORDLIST.length]!,
    SAS_WORDLIST[digest[7]! % SAS_WORDLIST.length]!,
  ];
  const hexRaw = bytesToHex(digest.subarray(8, 16)).toUpperCase();
  const hexFingerprint = `${hexRaw.slice(0, 4)}-${hexRaw.slice(4, 8)}-${hexRaw.slice(8, 12)}-${hexRaw.slice(12, 16)}`;
  return { numericCode, words, hexFingerprint };
}

export function normalizeDaemonStaticPub(pub: Uint8Array | string): Uint8Array {
  const raw = typeof pub === 'string' ? base64UrlDecode(pub) : pub;
  if (raw.byteLength !== 65 || raw[0] !== 0x04) {
    throw new Error('Invalid daemon static public key (expected 65-byte uncompressed P-256 key)');
  }
  return raw;
}

export function normalizeX25519PublicKey(pub: Uint8Array | string): Uint8Array {
  const raw = typeof pub === 'string' ? base64UrlDecode(pub) : pub;
  if (raw.byteLength !== 32) {
    throw new Error('Invalid raw X25519 public key (expected 32 bytes)');
  }
  return raw;
}

// ─── WebCrypto P-256 ECDH & ECDSA Primitives ─────────────────────────────────

export async function generateP256EcdhKeyPair(): Promise<{
  readonly privateKey: CryptoKey;
  readonly publicKey: CryptoKey;
  readonly rawPublicKey: Uint8Array;
}> {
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

// ─── Pure RFC 7748 X25519 (Constant-Time 16-Limb GF(2^255-19)) & RFC 8032 Ed25519 ──

const CURVE25519_P = (1n << 255n) - 19n;
const X25519_BASEPOINT_U = new Uint8Array(32);
X25519_BASEPOINT_U[0] = 9;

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

function decodeLittleEndian32(bytes: Uint8Array, maskHighBit = false): bigint {
  let acc = 0n;
  for (let i = 31; i >= 0; i -= 1) {
    const b = i === 31 && maskHighBit ? (bytes[i]! & 0x7f) : bytes[i]!;
    acc = (acc << 8n) | BigInt(b);
  }
  return acc;
}

// Constant-time GF(2^255 - 19) arithmetic using 16 signed 16-bit limbs stored in Float64Array
// (TweetNaCl / RFC 7748 Montgomery ladder; zero secret-dependent branches or variable-length BigInts).
function gf(init?: readonly number[]): Float64Array {
  const r = new Float64Array(16);
  if (init) {
    for (let i = 0; i < init.length; i += 1) r[i] = init[i]!;
  }
  return r;
}

const GF_A24 = gf([0xdb41, 1]); // 121665 = (486662 - 2) / 4

function gfCar(o: Float64Array): void {
  let c = 1;
  for (let i = 0; i < 16; i += 1) {
    const v = o[i]! + c + 65535;
    c = Math.floor(v / 65536);
    o[i] = v - c * 65536;
  }
  o[0] = o[0]! + (c - 1) * 38;
}

function gfSel(p: Float64Array, q: Float64Array, b: number): void {
  const c = ~(b - 1);
  for (let i = 0; i < 16; i += 1) {
    const pi = p[i]! | 0;
    const qi = q[i]! | 0;
    const t = c & (pi ^ qi);
    p[i] = pi ^ t;
    q[i] = qi ^ t;
  }
}

function gfAdd(o: Float64Array, a: Float64Array, b: Float64Array): void {
  for (let i = 0; i < 16; i += 1) o[i] = a[i]! + b[i]!;
}

function gfSub(o: Float64Array, a: Float64Array, b: Float64Array): void {
  for (let i = 0; i < 16; i += 1) o[i] = a[i]! - b[i]!;
}

function gfMul(o: Float64Array, a: Float64Array, b: Float64Array): void {
  const t = new Float64Array(31);
  for (let i = 0; i < 16; i += 1) {
    const ai = a[i]!;
    for (let j = 0; j < 16; j += 1) {
      t[i + j] = t[i + j]! + ai * b[j]!;
    }
  }
  for (let i = 0; i < 15; i += 1) {
    t[i] = t[i]! + 38 * t[i + 16]!;
  }
  for (let i = 0; i < 16; i += 1) {
    o[i] = t[i]!;
  }
  gfCar(o);
  gfCar(o);
}

function gfSqr(o: Float64Array, a: Float64Array): void {
  gfMul(o, a, a);
}

function gfInv(o: Float64Array, i: Float64Array): void {
  const c = gf();
  for (let a = 0; a < 16; a += 1) c[a] = i[a]!;
  for (let a = 253; a >= 0; a -= 1) {
    gfSqr(c, c);
    if (a !== 2 && a !== 4) gfMul(c, c, i);
  }
  for (let a = 0; a < 16; a += 1) o[a] = c[a]!;
}

function gfUnpack(o: Float64Array, n: Uint8Array): void {
  for (let i = 0; i < 16; i += 1) {
    o[i] = n[2 * i]! + (n[2 * i + 1]! << 8);
  }
  o[15] = o[15]! & 0x7fff;
}

function gfPack(o: Uint8Array, n: Float64Array): void {
  const t = gf();
  const m = gf();
  for (let i = 0; i < 16; i += 1) t[i] = n[i]!;
  gfCar(t);
  gfCar(t);
  gfCar(t);
  for (let j = 0; j < 2; j += 1) {
    m[0] = t[0]! - 0xffed;
    for (let i = 1; i < 15; i += 1) {
      m[i] = t[i]! - 0xffff - ((m[i - 1]! >> 16) & 1);
      m[i - 1] = m[i - 1]! & 0xffff;
    }
    m[15] = t[15]! - 0x7fff - ((m[14]! >> 16) & 1);
    const b = (m[15]! >> 16) & 1;
    m[14] = m[14]! & 0xffff;
    gfSel(t, m, 1 - b);
  }
  for (let i = 0; i < 16; i += 1) {
    o[2 * i] = t[i]! & 0xff;
    o[2 * i + 1] = t[i]! >> 8;
  }
}

/**
 * Pure constant-time RFC 7748 §5 X25519 Montgomery ladder scalar multiplication
 * (branchless fixed-limb GF(2^255-19), runtime-neutral across Browser/Bun/Node).
 */
export function x25519ScalarMult(scalar32: Uint8Array, uCoord32: Uint8Array): Uint8Array {
  if (scalar32.byteLength !== 32 || uCoord32.byteLength !== 32) {
    throw new Error('X25519 scalar and u-coordinate must each be 32 bytes');
  }
  const clamped = new Uint8Array(scalar32);
  clamped[0] = clamped[0]! & 248;
  clamped[31] = (clamped[31]! & 127) | 64;

  const x1 = gf();
  gfUnpack(x1, uCoord32);

  const x2 = gf([1]);
  const z2 = gf();
  const x3 = gf();
  for (let i = 0; i < 16; i += 1) x3[i] = x1[i]!;
  const z3 = gf([1]);

  const a = gf();
  const aa = gf();
  const b = gf();
  const bb = gf();
  const e = gf();
  const c = gf();
  const d = gf();
  const da = gf();
  const cb = gf();
  const sumDaCb = gf();
  const diffDaCb = gf();
  const a24e = gf();
  const t1 = gf();

  let swap = 0;
  for (let t = 254; t >= 0; t -= 1) {
    const kt = (clamped[t >>> 3]! >>> (t & 7)) & 1;
    swap ^= kt;
    gfSel(x2, x3, swap);
    gfSel(z2, z3, swap);
    swap = kt;

    gfAdd(a, x2, z2);
    gfSqr(aa, a);
    gfSub(b, x2, z2);
    gfSqr(bb, b);
    gfSub(e, aa, bb);
    gfAdd(c, x3, z3);
    gfSub(d, x3, z3);
    gfMul(da, d, a);
    gfMul(cb, c, b);
    gfAdd(sumDaCb, da, cb);
    gfSub(diffDaCb, da, cb);
    gfSqr(x3, sumDaCb);
    gfSqr(t1, diffDaCb);
    gfMul(z3, x1, t1);
    gfMul(x2, aa, bb);
    gfMul(a24e, GF_A24, e);
    gfAdd(t1, aa, a24e);
    gfMul(z2, e, t1);
  }

  gfSel(x2, x3, swap);
  gfSel(z2, z3, swap);

  const invZ2 = gf();
  gfInv(invZ2, z2);
  const res = gf();
  gfMul(res, x2, invZ2);

  const out = new Uint8Array(32);
  gfPack(out, res);

  clamped.fill(0);
  x1.fill(0);
  x2.fill(0);
  z2.fill(0);
  x3.fill(0);
  z3.fill(0);
  a.fill(0);
  aa.fill(0);
  b.fill(0);
  bb.fill(0);
  e.fill(0);
  c.fill(0);
  d.fill(0);
  da.fill(0);
  cb.fill(0);
  sumDaCb.fill(0);
  diffDaCb.fill(0);
  a24e.fill(0);
  t1.fill(0);
  invZ2.fill(0);
  res.fill(0);
  return out;
}

export function x25519PublicFromPrivate(rawPrivateKey32: Uint8Array): Uint8Array {
  return x25519ScalarMult(rawPrivateKey32, X25519_BASEPOINT_U);
}

export function generateRawX25519KeyPair(): {
  readonly rawPrivateKey: Uint8Array;
  readonly rawPublicKey: Uint8Array;
} {
  const rawPrivateKey = new Uint8Array(32);
  crypto.getRandomValues(rawPrivateKey);
  const rawPublicKey = x25519PublicFromPrivate(rawPrivateKey);
  return { rawPrivateKey, rawPublicKey };
}

export function x25519SharedSecretRaw(rawPrivateKey32: Uint8Array, peerRawPublicKey32: Uint8Array): Uint8Array {
  const secret = x25519ScalarMult(rawPrivateKey32, peerRawPublicKey32);
  // Reject all-zero low-order shared secret per RFC 7748 §6.1
  let nonZero = 0;
  for (let i = 0; i < secret.byteLength; i += 1) nonZero |= secret[i]!;
  if (nonZero === 0) {
    throw new Error('Invalid X25519 shared secret (low-order peer public key rejected)');
  }
  return secret;
}

/**
 * Validate a 32-byte compressed Ed25519 point per RFC 8032 §5.1.3 with strict small-subgroup
 * torsion rejection (rejects non-canonical `y >= p`, off-curve points, non-canonical `x=0` sign bit,
 * and all 8 low-order torsion points of orders 1, 2, 4, and 8).
 */
export function isValidEd25519Point(raw32: Uint8Array): boolean {
  if (raw32.byteLength !== 32) return false;
  const signBit = (raw32[31]! & 0x80) !== 0;
  const y = decodeLittleEndian32(raw32, true);
  if (y >= CURVE25519_P) return false;
  if (
    y === 0n
    || y === 1n
    || y === CURVE25519_P - 1n
    || y === ED25519_ORDER8_Y
    || y === CURVE25519_P - ED25519_ORDER8_Y
  ) {
    return false;
  }
  const y2 = (y * y) % CURVE25519_P;
  const u = (y2 - 1n + CURVE25519_P) % CURVE25519_P;
  const v = (ED25519_D * y2 + 1n) % CURVE25519_P;
  const v3 = ((v * v) % CURVE25519_P) * v % CURVE25519_P;
  const v7 = ((v3 * v3) % CURVE25519_P) * v % CURVE25519_P;
  let x = ((u * v3) % CURVE25519_P) * modPow((u * v7) % CURVE25519_P, (CURVE25519_P - 5n) >> 3n, CURVE25519_P) % CURVE25519_P;
  const vx2 = (v * ((x * x) % CURVE25519_P)) % CURVE25519_P;
  if (vx2 !== u) {
    if (vx2 === (CURVE25519_P - u) % CURVE25519_P) {
      x = (x * ED25519_SQRT_M1) % CURVE25519_P;
    } else {
      return false;
    }
  }
  if (x === 0n && signBit) return false;
  return true;
}

// ─── HKDF-SHA-256 & AES-256-GCM ──────────────────────────────────────────────

export async function hkdfSha256(
  ikm: Uint8Array,
  salt: Uint8Array,
  info: Uint8Array,
  lengthBytes: number,
): Promise<Uint8Array> {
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

// ─── Pure RFC 8439 ChaCha20-Poly1305 AEAD (runtime-neutral across Browser/Bun/Node) ─

const CHACHA20_CONSTANTS = [0x61707865, 0x3320646e, 0x79622d32, 0x6b206574] as const;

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

/**
 * Constant-time RFC 8439 Poly1305 MAC using 10 fixed 13-bit limbs (130 bits total).
 * Avoids variable-time BigInt modular arithmetic while keeping every intermediate
 * accumulation strictly below 2^34 (exact inside IEEE-754 double integers).
 */
function poly1305Tag(otk32: Uint8Array, macData: Uint8Array): Uint8Array {
  // Clamp r per RFC 8439 Section 2.5
  const rb = new Uint8Array(17);
  for (let i = 0; i < 16; i += 1) rb[i] = otk32[i]!;
  rb[3] = rb[3]! & 15;
  rb[7] = rb[7]! & 15;
  rb[11] = rb[11]! & 15;
  rb[15] = rb[15]! & 15;
  rb[4] = rb[4]! & 252;
  rb[8] = rb[8]! & 252;
  rb[12] = rb[12]! & 252;

  const r = new Uint32Array(10);
  for (let limb = 0; limb < 10; limb += 1) {
    const bitOff = limb * 13;
    const byteOff = bitOff >>> 3;
    const shift = bitOff & 7;
    const word = (rb[byteOff]! | ((rb[byteOff + 1] ?? 0) << 8) | ((rb[byteOff + 2] ?? 0) << 16)) >>> shift;
    r[limb] = word & 0x1fff;
  }

  const h = new Uint32Array(10);
  const block = new Uint8Array(18);
  const t = new Float64Array(10);

  for (let offset = 0; offset < macData.byteLength; offset += 16) {
    const len = Math.min(16, macData.byteLength - offset);
    block.fill(0);
    for (let i = 0; i < len; i += 1) block[i] = macData[offset + i]!;
    block[len] = 1; // hibit = 2^(8 * len)

    // h += block (10 x 13-bit limbs)
    for (let limb = 0; limb < 10; limb += 1) {
      const bitOff = limb * 13;
      const byteOff = bitOff >>> 3;
      const shift = bitOff & 7;
      const word = (block[byteOff]! | (block[byteOff + 1]! << 8) | ((block[byteOff + 2] ?? 0) << 16)) >>> shift;
      h[limb] = (h[limb]! + (word & 0x1fff)) >>> 0;
    }

    // h = (h * r) mod (2^130 - 5), using 2^130 === 5 (mod p)
    for (let k = 0; k < 10; k += 1) {
      let sum = 0;
      for (let i = 0; i <= k; i += 1) {
        sum += h[i]! * r[k - i]!;
      }
      for (let i = k + 1; i < 10; i += 1) {
        sum += 5 * h[i]! * r[10 + k - i]!;
      }
      t[k] = sum;
    }

    // Carry propagation across 10 x 13-bit limbs
    let carry = 0;
    for (let k = 0; k < 10; k += 1) {
      const v = t[k]! + carry;
      carry = Math.floor(v / 8192);
      h[k] = (v - carry * 8192) >>> 0;
    }
    // Fold top carry back with * 5
    let v0 = h[0]! + carry * 5;
    let c0 = Math.floor(v0 / 8192);
    h[0] = (v0 - c0 * 8192) >>> 0;
    h[1] = (h[1]! + c0) >>> 0;
  }

  // Full carry propagation
  let c = 0;
  for (let k = 0; k < 10; k += 1) {
    const v = h[k]! + c;
    h[k] = v & 0x1fff;
    c = v >>> 13;
  }
  c *= 5;
  for (let k = 0; k < 10; k += 1) {
    const v = h[k]! + c;
    h[k] = v & 0x1fff;
    c = v >>> 13;
  }

  // Branchless conditional subtraction of p = 2^130 - 5:
  // Compute g = h + 5; if g >= 2^130 (carry out of limb 9 == 1), select g mod 2^130.
  const g = new Uint32Array(10);
  let gc = 5;
  for (let k = 0; k < 10; k += 1) {
    const v = h[k]! + gc;
    g[k] = v & 0x1fff;
    gc = v >>> 13;
  }
  // mask = 0xffffffff if gc === 1 else 0x00000000
  const mask = (0 - (gc & 1)) >>> 0;
  const invMask = (~mask) >>> 0;
  for (let k = 0; k < 10; k += 1) {
    h[k] = ((h[k]! & invMask) | (g[k]! & mask)) >>> 0;
  }

  // Pack lowest 128 bits of h into little-endian bytes and add s (otk32[16..32]) mod 2^128
  const tag = new Uint8Array(16);
  let addCarry = 0;
  for (let byteIdx = 0; byteIdx < 16; byteIdx += 1) {
    const bitStart = byteIdx * 8;
    const l0 = Math.floor(bitStart / 13);
    const l0Shift = bitStart % 13;
    let hByte = (h[l0]! >>> l0Shift) & 0xff;
    const bitsFromL0 = 13 - l0Shift;
    if (bitsFromL0 < 8 && l0 + 1 < 10) {
      hByte |= ((h[l0 + 1]! << bitsFromL0) & 0xff);
    }
    const sum = hByte + otk32[16 + byteIdx]! + addCarry;
    tag[byteIdx] = sum & 0xff;
    addCarry = sum >>> 8;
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
