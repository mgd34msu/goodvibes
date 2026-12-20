import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  scrypt,
  sign,
  timingSafeEqual,
  verify,
} from 'node:crypto';

/**
 * Cluster Group Cryptography lifted from v3 `platform/cluster/group-crypto.ts`:
 * - Crockford base32 `groupId` (`g` + 16 chars, 80 random bits)
 * - `gvj1-XXXX-...` join keys (160 random bits) + normalization preserving arbitrary passphrase entropy
 * - Async `scrypt` (`N=32768, r=8, p=1`) join-key verifier so event loop never stalls
 * - Long-lived per-node Ed25519 (identity signing) + X25519 (ephemeral-static AEAD sealing) keypairs
 * - `sealForMember` / `openSealedEnvelope` (ephemeral X25519 -> HKDF-SHA-256 with domain context -> AES-256-GCM)
 */

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const CLUSTER_GROUP_MATERIAL_SECRET_KEY = 'GOODVIBES_CLUSTER_GROUP_MATERIAL';

export interface NodeKeyBundle {
  readonly identityPublicPem: string;
  readonly identityPrivatePem: string;
  readonly agreementPublicPem: string;
  readonly agreementPrivatePem: string;
}

export interface NodePublicKeys {
  readonly identityPublicPem: string;
  readonly agreementPublicPem: string;
}

export interface WrappedKeyEnvelope {
  readonly version: 1;
  readonly context: string;
  readonly ephemeralPublicPem: string;
  readonly ivBase64Url: string;
  readonly tagBase64Url: string;
  readonly ciphertextBase64Url: string;
}

const ALLOWED_WRAPPED_KEY_ENVELOPE_KEYS: ReadonlySet<string> = new Set([
  'version',
  'context',
  'ephemeralPublicPem',
  'ivBase64Url',
  'tagBase64Url',
  'ciphertextBase64Url',
]);

/** Strict runtime validator for `WrappedKeyEnvelope` wire payloads (rejects unknown own properties). */
export function isWrappedKeyEnvelope(value: unknown): value is WrappedKeyEnvelope {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  for (const key of Object.getOwnPropertyNames(rec)) {
    if (!ALLOWED_WRAPPED_KEY_ENVELOPE_KEYS.has(key)) return false;
  }
  return (
    rec.version === 1 &&
    typeof rec.context === 'string' &&
    rec.context.length > 0 &&
    typeof rec.ephemeralPublicPem === 'string' &&
    rec.ephemeralPublicPem.length > 0 &&
    typeof rec.ivBase64Url === 'string' &&
    rec.ivBase64Url.length > 0 &&
    typeof rec.tagBase64Url === 'string' &&
    rec.tagBase64Url.length > 0 &&
    typeof rec.ciphertextBase64Url === 'string'
  );
}

function encodeCrockford(bytes: Uint8Array): string {
  let out = '';
  let bits = 0;
  let value = 0;
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += CROCKFORD[(value >>> bits) & 31]!;
    }
  }
  if (bits > 0) {
    out += CROCKFORD[(value << (5 - bits)) & 31]!;
  }
  return out;
}

/** Generate an 80-bit Crockford base32 group ID (`g` + 16 chars). */
export function generateGroupId(): string {
  return `g${encodeCrockford(randomBytes(10)).slice(0, 16).toLowerCase()}`;
}

export function isValidGroupId(value: unknown): value is string {
  return typeof value === 'string' && /^g[0-9a-hjkmnp-tv-z]{16}$/.test(value);
}

/** Generate a 160-bit Crockford base32 formatted join key (`gvj1-XXXX-XXXX-...`). */
export function generateJoinKey(): string {
  const raw = encodeCrockford(randomBytes(20)).slice(0, 32);
  const groups: string[] = [];
  for (let i = 0; i < raw.length; i += 4) groups.push(raw.slice(i, i + 4));
  return `gvj1-${groups.join('-')}`;
}

/**
 * Normalize a `gvj1-` join key (case-insensitive, Crockford typo aliases O->0, I/L->1, strip hyphens/spaces).
 * Non-`gvj1-` operator passphrases are trimmed only so full passphrase entropy is preserved!
 */
export function normalizeJoinKey(raw: string): string {
  const trimmed = raw.trim();
  if (!/^gvj1[- ]/i.test(trimmed)) return trimmed;
  const body = trimmed
    .slice(5)
    .toUpperCase()
    .replace(/[\s-]+/g, '')
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1');
  return `gvj1-${body}`;
}

export function deriveJoinSalt(groupId: string): string {
  return createHmac('sha256', 'goodvibes-join-salt-v1')
    .update(groupId)
    .digest()
    .subarray(0, 16)
    .toString('base64url');
}

export function deriveJoinVerifier(joinKey: string, groupId: string): Promise<string> {
  const normalized = normalizeJoinKey(joinKey);
  const salt = deriveJoinSalt(groupId);
  return new Promise<string>((resolve, reject) => {
    scrypt(normalized, salt, 32, { N: 32768, r: 8, p: 1, maxmem: 96 * 1024 * 1024 }, (err, derived) => {
      if (err) reject(err);
      else resolve(derived.toString('base64url'));
    });
  });
}

export function secretsMatch(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

export function generateNodeKeyBundle(): NodeKeyBundle {
  const ed = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const x = generateKeyPairSync('x25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return {
    identityPublicPem: ed.publicKey,
    identityPrivatePem: ed.privateKey,
    agreementPublicPem: x.publicKey,
    agreementPrivatePem: x.privateKey,
  };
}

const SYMMETRIC_GROUP_KEY_BASE64URL_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export function generateSymmetricGroupKey(): string {
  return randomBytes(32).toString('base64url');
}

/** Validate that `value` is a canonical base64url-encoded 32-byte symmetric group key. */
export function isValidSymmetricGroupKey(value: unknown): value is string {
  if (typeof value !== 'string' || !SYMMETRIC_GROUP_KEY_BASE64URL_PATTERN.test(value)) {
    return false;
  }
  const decoded = Buffer.from(value, 'base64url');
  return decoded.length === 32 && decoded.toString('base64url') === value;
}

export function signWithIdentity(identityPrivatePem: string, payload: Uint8Array | string): string {
  const data = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : Buffer.from(payload);
  return sign(null, data, createPrivateKey(identityPrivatePem)).toString('base64url');
}

const ED25519_SIGNATURE_BASE64URL_PATTERN = /^[A-Za-z0-9_-]{86}$/;

export function verifyWithIdentity(identityPublicPem: string, payload: Uint8Array | string, signatureBase64Url: string): boolean {
  if (!isValidEd25519PublicPem(identityPublicPem)) return false;
  if (typeof signatureBase64Url !== 'string' || !ED25519_SIGNATURE_BASE64URL_PATTERN.test(signatureBase64Url)) {
    return false;
  }
  try {
    const sig = Buffer.from(signatureBase64Url, 'base64url');
    if (sig.length !== 64 || sig.toString('base64url') !== signatureBase64Url) {
      return false;
    }
    const data = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : Buffer.from(payload);
    return verify(null, data, createPublicKey(identityPublicPem), sig);
  } catch {
    return false;
  }
}

const PUBLIC_KEY_PEM_HEADER = '-----BEGIN PUBLIC KEY-----';
const PUBLIC_KEY_PEM_FOOTER = '-----END PUBLIC KEY-----';
const PRIVATE_KEY_PEM_HEADER = '-----BEGIN PRIVATE KEY-----';
const PRIVATE_KEY_PEM_FOOTER = '-----END PRIVATE KEY-----';
const SPKI_CURVE25519_DER_BYTES = 44;
const PKCS8_CURVE25519_DER_BYTES = 48;
const SPKI_CURVE25519_RAW_OFFSET = 12;
const PEM_BASE64_LINE_PATTERN = /^[A-Za-z0-9+/=]{1,64}$/;
const CANONICAL_PEM_BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function decodeStrictSingleBlockPem(
  pem: string,
  expectedHeader: string,
  expectedFooter: string,
): Buffer | null {
  if (typeof pem !== 'string' || pem.length === 0) return null;
  if (!pem.endsWith('\n') || pem.includes('\r')) return null;
  const lines = pem.slice(0, -1).split('\n');
  if (lines.length !== 3) return null;
  if (lines[0] !== expectedHeader || lines[2] !== expectedFooter) {
    return null;
  }
  const b64 = lines[1]!;
  if (
    b64.length === 0 ||
    !PEM_BASE64_LINE_PATTERN.test(b64) ||
    !CANONICAL_PEM_BASE64_PATTERN.test(b64)
  ) {
    return null;
  }
  const der = Buffer.from(b64, 'base64');
  if (der.length === 0 || der.toString('base64') !== b64) {
    return null;
  }
  if (pem !== `${expectedHeader}\n${b64}\n${expectedFooter}\n`) {
    return null;
  }
  return der;
}

/**
 * RFC 7748 Curve25519 low-order u-coordinates (with bit 255 cleared) that yield the
 * all-zero shared secret under X25519 scalar multiplication.
 */
const X25519_LOW_ORDER_POINTS_HEX: ReadonlySet<string> = new Set([
  // 0
  '0000000000000000000000000000000000000000000000000000000000000000',
  // 1
  '0100000000000000000000000000000000000000000000000000000000000000',
  // 325606250916557431795983626356110631294008115727848805560023387167927233504 (order 8)
  'e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800',
  // 39382357235489614581723060781553021112529911719440698176882885853963445705823 (order 8)
  '5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157',
  // p - 1 (order 2)
  'ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f',
  // p (equiv 0 mod p)
  'edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f',
  // p + 1 (equiv 1 mod p)
  'eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f',
]);

let cachedX25519ValidationProbeKey: ReturnType<typeof createPrivateKey> | null = null;
function getX25519ValidationProbePrivateKey(): ReturnType<typeof createPrivateKey> {
  if (!cachedX25519ValidationProbeKey) {
    const probe = generateKeyPairSync('x25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    cachedX25519ValidationProbeKey = createPrivateKey(probe.privateKey);
  }
  return cachedX25519ValidationProbeKey;
}

/** Return the canonical 44-byte SPKI DER for a valid canonical Ed25519 public key PEM, or `null` if invalid. */
export function ed25519PublicPemToSpkiDer(pem: unknown): Buffer | null {
  if (typeof pem !== 'string') return null;
  const der = decodeStrictSingleBlockPem(pem, PUBLIC_KEY_PEM_HEADER, PUBLIC_KEY_PEM_FOOTER);
  if (!der || der.length !== SPKI_CURVE25519_DER_BYTES) return null;
  try {
    const key = createPublicKey({ key: der, format: 'der', type: 'spki' });
    if (key.type !== 'public' || key.asymmetricKeyType !== 'ed25519') {
      return null;
    }
    const exported = key.export({ type: 'spki', format: 'der' });
    return exported.length === SPKI_CURVE25519_DER_BYTES && timingSafeEqual(der, exported)
      ? exported
      : null;
  } catch {
    return null;
  }
}

/**
 * Return the canonical 44-byte SPKI DER for a valid canonical non-low-order X25519 public key PEM,
 * or `null` if invalid or low-order.
 */
export function x25519PublicPemToSpkiDer(pem: unknown): Buffer | null {
  if (typeof pem !== 'string') return null;
  const der = decodeStrictSingleBlockPem(pem, PUBLIC_KEY_PEM_HEADER, PUBLIC_KEY_PEM_FOOTER);
  if (!der || der.length !== SPKI_CURVE25519_DER_BYTES) return null;
  try {
    const key = createPublicKey({ key: der, format: 'der', type: 'spki' });
    if (key.type !== 'public' || key.asymmetricKeyType !== 'x25519') {
      return null;
    }
    const exported = key.export({ type: 'spki', format: 'der' });
    if (exported.length !== SPKI_CURVE25519_DER_BYTES || !timingSafeEqual(der, exported)) {
      return null;
    }
    const raw = Buffer.from(exported.subarray(SPKI_CURVE25519_RAW_OFFSET));
    if (raw.length !== 32) return null;
    raw[31] = (raw[31] ?? 0) & 0x7f;
    if (X25519_LOW_ORDER_POINTS_HEX.has(raw.toString('hex'))) {
      return null;
    }
    const shared = diffieHellman({
      privateKey: getX25519ValidationProbePrivateKey(),
      publicKey: key,
    });
    assertNonZeroSharedSecret(shared);
    return shared.length === 32 ? exported : null;
  } catch {
    return null;
  }
}

/** Constant-time canonical SPKI DER comparison for two Ed25519 public key PEMs. */
export function sameEd25519PublicKey(a: unknown, b: unknown): boolean {
  const derA = ed25519PublicPemToSpkiDer(a);
  const derB = ed25519PublicPemToSpkiDer(b);
  return derA !== null && derB !== null && derA.length === derB.length && timingSafeEqual(derA, derB);
}

/** Constant-time canonical SPKI DER comparison for two non-low-order X25519 public key PEMs. */
export function sameX25519PublicKey(a: unknown, b: unknown): boolean {
  const derA = x25519PublicPemToSpkiDer(a);
  const derB = x25519PublicPemToSpkiDer(b);
  return derA !== null && derB !== null && derA.length === derB.length && timingSafeEqual(derA, derB);
}

/** Validate that `pem` is a well-formed canonical single-block SPKI Ed25519 public key PEM (never a private key or wrong curve). */
export function isValidEd25519PublicPem(pem: string): boolean {
  return ed25519PublicPemToSpkiDer(pem) !== null;
}

/**
 * Validate that `pem` is a well-formed canonical single-block SPKI X25519 public key PEM AND reject RFC 7748
 * all-zero / low-order Curve25519 points so ephemeral-static sealing can never throw or produce an all-zero secret.
 */
export function isValidX25519PublicPem(pem: string): boolean {
  return x25519PublicPemToSpkiDer(pem) !== null;
}

/** Validate that `publicPem` and `privatePem` form a matching, well-formed single-block Ed25519 keypair. */
export function isValidEd25519KeyPair(publicPem: string, privatePem: string): boolean {
  if (!isValidEd25519PublicPem(publicPem)) return false;
  const privDer = decodeStrictSingleBlockPem(privatePem, PRIVATE_KEY_PEM_HEADER, PRIVATE_KEY_PEM_FOOTER);
  if (!privDer || privDer.length !== PKCS8_CURVE25519_DER_BYTES) return false;
  try {
    const privKey = createPrivateKey({ key: privDer, format: 'der', type: 'pkcs8' });
    if (privKey.type !== 'private' || privKey.asymmetricKeyType !== 'ed25519') {
      return false;
    }
    const exportedPriv = privKey.export({ type: 'pkcs8', format: 'der' });
    if (exportedPriv.length !== PKCS8_CURVE25519_DER_BYTES || !timingSafeEqual(privDer, exportedPriv)) {
      return false;
    }
    const derivedDer = createPublicKey(privKey).export({ type: 'spki', format: 'der' });
    const providedDer = createPublicKey(publicPem).export({ type: 'spki', format: 'der' });
    return derivedDer.length === providedDer.length && timingSafeEqual(derivedDer, providedDer);
  } catch {
    return false;
  }
}

/** Validate that `publicPem` and `privatePem` form a matching, well-formed, single-block non-low-order X25519 keypair. */
export function isValidX25519KeyPair(publicPem: string, privatePem: string): boolean {
  if (!isValidX25519PublicPem(publicPem)) return false;
  const privDer = decodeStrictSingleBlockPem(privatePem, PRIVATE_KEY_PEM_HEADER, PRIVATE_KEY_PEM_FOOTER);
  if (!privDer || privDer.length !== PKCS8_CURVE25519_DER_BYTES) return false;
  try {
    const privKey = createPrivateKey({ key: privDer, format: 'der', type: 'pkcs8' });
    if (privKey.type !== 'private' || privKey.asymmetricKeyType !== 'x25519') {
      return false;
    }
    const exportedPriv = privKey.export({ type: 'pkcs8', format: 'der' });
    if (exportedPriv.length !== PKCS8_CURVE25519_DER_BYTES || !timingSafeEqual(privDer, exportedPriv)) {
      return false;
    }
    const derivedDer = createPublicKey(privKey).export({ type: 'spki', format: 'der' });
    const providedDer = createPublicKey(publicPem).export({ type: 'spki', format: 'der' });
    return derivedDer.length === providedDer.length && timingSafeEqual(derivedDer, providedDer);
  } catch {
    return false;
  }
}

function assertNonZeroSharedSecret(shared: Buffer): void {
  let nonZero = 0;
  for (const byte of shared) nonZero |= byte;
  if (shared.length === 0 || nonZero === 0) {
    throw new Error('Low-order X25519 public key rejected (all-zero shared secret)');
  }
}

const STRICT_BASE64URL_PATTERN = /^[A-Za-z0-9_-]*$/;

function decodeStrictBase64Url(raw: string, label: string): Buffer {
  if (typeof raw !== 'string' || !STRICT_BASE64URL_PATTERN.test(raw)) {
    throw new Error(`Malformed canonical base64url ${label}`);
  }
  const decoded = Buffer.from(raw, 'base64url');
  if (decoded.toString('base64url') !== raw) {
    throw new Error(`Non-canonical base64url ${label}`);
  }
  return decoded;
}

function buildSealTranscript(
  context: string,
  ephSpkiDer: Buffer,
  recipientSpkiDer: Buffer,
  additionalAad?: string,
): Buffer {
  const parts: Buffer[] = [
    Buffer.from(context, 'utf8'),
    Buffer.from([0]),
    ephSpkiDer,
    recipientSpkiDer,
  ];
  if (additionalAad !== undefined && additionalAad.length > 0) {
    parts.push(Buffer.from([0]), Buffer.from(additionalAad, 'utf8'));
  }
  return Buffer.concat(parts);
}

/**
 * Seal a payload specifically for one cluster member's X25519 public key using ephemeral-static
 * X25519 -> HKDF-SHA-256 (domain-separated by `context`, ephemeral & recipient SPKI keys, and optional `additionalAad`)
 * -> AES-256-GCM (AAD bound to `context`, ephemeral & recipient SPKI keys, and optional `additionalAad`).
 */
export function sealForMember(
  recipientAgreementPublicPem: string,
  plaintext: Uint8Array | string,
  context: string,
  additionalAad?: string,
): WrappedKeyEnvelope {
  if (!isValidX25519PublicPem(recipientAgreementPublicPem)) {
    throw new Error('Invalid or low-order X25519 recipient public key PEM');
  }
  const eph = generateKeyPairSync('x25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const recipientPubKey = createPublicKey(recipientAgreementPublicPem);
  const ephPrivKey = createPrivateKey(eph.privateKey);
  const ephPubKey = createPublicKey(eph.publicKey);
  const shared = diffieHellman({
    privateKey: ephPrivKey,
    publicKey: recipientPubKey,
  });
  assertNonZeroSharedSecret(shared);
  const ephSpkiDer = ephPubKey.export({ type: 'spki', format: 'der' });
  const recipientSpkiDer = recipientPubKey.export({ type: 'spki', format: 'der' });
  const transcript = buildSealTranscript(context, ephSpkiDer, recipientSpkiDer, additionalAad);
  const key = Buffer.from(
    hkdfSync(
      'sha256',
      shared,
      Buffer.from(context, 'utf8'),
      Buffer.concat([Buffer.from('gv-seal:', 'utf8'), transcript]),
      32,
    ),
  );
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
  cipher.setAAD(transcript);
  const data = typeof plaintext === 'string' ? Buffer.from(plaintext, 'utf8') : Buffer.from(plaintext);
  const ct = Buffer.concat([cipher.update(data), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    version: 1,
    context,
    ephemeralPublicPem: eph.publicKey,
    ivBase64Url: iv.toString('base64url'),
    tagBase64Url: tag.toString('base64url'),
    ciphertextBase64Url: ct.toString('base64url'),
  };
}

export function openSealedEnvelope(
  recipientAgreementPrivatePem: string,
  envelope: WrappedKeyEnvelope,
  expectedContext: string,
  expectedAdditionalAad?: string,
): Buffer {
  if (envelope.version !== 1 || envelope.context !== expectedContext) {
    throw new Error(`Sealed envelope context mismatch (expected "${expectedContext}", got "${envelope.context}")`);
  }
  if (!isValidX25519PublicPem(envelope.ephemeralPublicPem)) {
    throw new Error('Invalid or low-order X25519 ephemeral public key PEM in sealed envelope');
  }
  const recipientPrivKey = createPrivateKey(recipientAgreementPrivatePem);
  if (recipientPrivKey.type !== 'private' || recipientPrivKey.asymmetricKeyType !== 'x25519') {
    throw new Error('Invalid X25519 recipient private key');
  }
  const ephPubKey = createPublicKey(envelope.ephemeralPublicPem);
  const shared = diffieHellman({
    privateKey: recipientPrivKey,
    publicKey: ephPubKey,
  });
  assertNonZeroSharedSecret(shared);
  const iv = decodeStrictBase64Url(envelope.ivBase64Url, 'AES-256-GCM IV or authentication tag');
  const tag = decodeStrictBase64Url(envelope.tagBase64Url, 'AES-256-GCM IV or authentication tag');
  if (iv.length !== 12 || tag.length !== 16) {
    throw new Error('Malformed AES-256-GCM IV or authentication tag');
  }
  const ct = decodeStrictBase64Url(envelope.ciphertextBase64Url, 'AES-256-GCM ciphertext');
  const ephSpkiDer = ephPubKey.export({ type: 'spki', format: 'der' });
  const recipientSpkiDer = createPublicKey(recipientPrivKey).export({ type: 'spki', format: 'der' });
  const transcript = buildSealTranscript(expectedContext, ephSpkiDer, recipientSpkiDer, expectedAdditionalAad);
  const key = Buffer.from(
    hkdfSync(
      'sha256',
      shared,
      Buffer.from(expectedContext, 'utf8'),
      Buffer.concat([Buffer.from('gv-seal:', 'utf8'), transcript]),
      32,
    ),
  );
  const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
  decipher.setAAD(transcript);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]);
}

export interface EncryptedGroupPayload {
  readonly v: 1;
  readonly ivBase64Url: string;
  readonly tagBase64Url: string;
  readonly ciphertextBase64Url: string;
}

/**
 * Derive a domain-separated 32-byte HKDF-SHA-256 subkey for a specific `(groupId, gen, purpose)`
 * from the symmetric group epoch key.
 */
export function deriveEpochSubkey(
  groupKeyBase64Url: string,
  groupId: string,
  gen: number,
  purpose: 'aead' | 'mac' | 'commitment',
): Buffer {
  if (!isValidSymmetricGroupKey(groupKeyBase64Url)) {
    throw new Error('Invalid symmetric group key (expected canonical 32-byte base64url key)');
  }
  const ikm = Buffer.from(groupKeyBase64Url, 'base64url');
  const salt = Buffer.from(`goodvibes-cluster-epoch-v1:${groupId}:${Math.trunc(gen)}`, 'utf8');
  const info = Buffer.from(`gv-epoch-subkey:${purpose}`, 'utf8');
  return Buffer.from(hkdfSync('sha256', ikm, salt, info, 32));
}

/** Cryptographic commitment to a group key generation (safe to publish in authority records). */
export function keyCommitment(groupId: string, gen: number, groupKeyBase64Url: string): string {
  const subkey = deriveEpochSubkey(groupKeyBase64Url, groupId, gen, 'commitment');
  return createHmac('sha256', subkey)
    .update(`goodvibes-key-commitment-v1:${groupId}:${Math.trunc(gen)}`)
    .digest('base64url');
}

/**
 * Encrypt a cluster group wire payload with AES-256-GCM using an HKDF-derived epoch subkey
 * and authenticated additional data (`aad`) bound to the envelope header.
 */
export function encryptGroupPayload(params: {
  readonly groupKeyBase64Url: string;
  readonly groupId: string;
  readonly gen: number;
  readonly plaintext: Uint8Array | string;
  readonly aad: string;
}): EncryptedGroupPayload {
  const subkey = deriveEpochSubkey(params.groupKeyBase64Url, params.groupId, params.gen, 'aead');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', subkey, iv, { authTagLength: 16 });
  cipher.setAAD(Buffer.from(params.aad, 'utf8'));
  const data = typeof params.plaintext === 'string' ? Buffer.from(params.plaintext, 'utf8') : Buffer.from(params.plaintext);
  const ct = Buffer.concat([cipher.update(data), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    v: 1,
    ivBase64Url: iv.toString('base64url'),
    tagBase64Url: tag.toString('base64url'),
    ciphertextBase64Url: ct.toString('base64url'),
  };
}

/**
 * Decrypt and authenticate a cluster group wire payload with AES-256-GCM.
 * Throws if ciphertext, auth tag, IV, epoch key, or header AAD was tampered with.
 */
export function decryptGroupPayload(params: {
  readonly groupKeyBase64Url: string;
  readonly groupId: string;
  readonly gen: number;
  readonly encrypted: EncryptedGroupPayload;
  readonly aad: string;
}): Buffer {
  if (!params.encrypted || params.encrypted.v !== 1) {
    throw new Error('Unsupported encrypted group payload version');
  }
  const subkey = deriveEpochSubkey(params.groupKeyBase64Url, params.groupId, params.gen, 'aead');
  const iv = decodeStrictBase64Url(params.encrypted.ivBase64Url, 'AES-256-GCM IV or authentication tag');
  const tag = decodeStrictBase64Url(params.encrypted.tagBase64Url, 'AES-256-GCM IV or authentication tag');
  if (iv.length !== 12 || tag.length !== 16) {
    throw new Error('Malformed AES-256-GCM IV or authentication tag');
  }
  const ct = decodeStrictBase64Url(params.encrypted.ciphertextBase64Url, 'AES-256-GCM ciphertext');
  const decipher = createDecipheriv('aes-256-gcm', subkey, iv, { authTagLength: 16 });
  decipher.setAAD(Buffer.from(params.aad, 'utf8'));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]);
}
