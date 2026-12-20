import {
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  sign as nodeSign,
  verify as nodeVerify,
  type KeyObject,
} from 'node:crypto';
import {
  RELAY_IDENTITY_SECRET_KEY,
  base64UrlDecode,
  base64UrlEncode,
  concatBytes,
  deriveRendezvousId,
  isValidEd25519Point,
  type RelaySecretStorePort,
} from '@goodvibes/relay-protocol';

export {
  RELAY_IDENTITY_SECRET_KEY,
  aesGcmDecrypt,
  aesGcmEncrypt,
  base64UrlDecode,
  base64UrlEncode,
  bytesToHex,
  chacha20Poly1305Decrypt,
  chacha20Poly1305Encrypt,
  concatBytes,
  constantTimeEqualBytes,
  deriveRelayVerificationCode,
  deriveRendezvousId,
  deriveX25519RendezvousId,
  ecdhSharedSecret,
  generateP256EcdhKeyPair,
  generateRawX25519KeyPair,
  hexToBytes,
  hkdfSha256,
  importAesGcmKey,
  importP256EcdhPublicKey,
  importP256EcdsaPublicKey,
  isValidEd25519Point,
  normalizeDaemonStaticPub,
  normalizeX25519PublicKey,
  sha256Bytes,
  toArrayBuffer,
  x25519PublicFromPrivate,
  x25519ScalarMult,
  x25519SharedSecretRaw,
  type RelayCipherSuite,
  type RelaySecretStorePort,
  type RelayVerificationCode,
} from '@goodvibes/relay-protocol';

/**
 * Daemon-side Relay Identity Store & Node `KeyObject` X25519/Ed25519 helpers.
 * All shared cryptographic primitives (P-256, X25519 raw, Ed25519 point validation,
 * HKDF-SHA-256, AES-256-GCM, ChaCha20-Poly1305, SAS derivation) live canonically in `@goodvibes/relay-protocol`.
 */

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

// ─── Node KeyObject X25519 & Ed25519 Wrappers ────────────────────────────────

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
        } catch {
          throw new Error('Corrupt persisted relay identity in secret store (invalid JSON)');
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
