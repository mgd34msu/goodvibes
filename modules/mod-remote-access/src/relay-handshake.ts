import type { KeyObject } from 'node:crypto';
import {
  aesGcmDecrypt,
  aesGcmEncrypt,
  chacha20Poly1305Decrypt,
  chacha20Poly1305Encrypt,
  concatBytes,
  deriveRelayVerificationCode,
  ecdhSharedSecret,
  generateP256EcdhKeyPair,
  generateX25519KeyPair,
  hkdfSha256,
  importAesGcmKey,
  importP256EcdhPublicKey,
  importX25519PublicKey,
  sha256Bytes,
  x25519SharedSecret,
  type RelayCipherSuite,
  type RelayIdentityKeyPair,
  type RelayVerificationCode,
} from './relay-crypto.ts';

/**
 * Noise-NK-shaped E2E Handshake + Ordered Replay-Resistant Secure Channel lifted from
 * v3 `transport-core/src/relay/{handshake,secure-channel}.ts`, extended with:
 * - Transcript-bound + counter-bound AEAD AAD on every record
 * - SAS / verification code derivation (`channel.verificationCode`)
 * - Both P-256/AES-256-GCM (v3 canonical) and X25519/ChaCha20-Poly1305 Noise-NK suites
 */

const HANDSHAKE_LABEL = new TextEncoder().encode('gv-relay-e2e/v1');
const X25519_HANDSHAKE_LABEL = new TextEncoder().encode('gv-relay-e2e-x25519/v1');
const CONFIRM_PLAINTEXT = new TextEncoder().encode('gv-relay-confirm');
const CONFIRM_NONCE = new Uint8Array(12); // all-zero nonce used ONCE under unique confirmKey
const C2D_NONCE_PREFIX = new TextEncoder().encode('c2d\0');
const D2C_NONCE_PREFIX = new TextEncoder().encode('d2c\0');
const MAX_COUNTER = 0xffff_ffff_ffff_ff00n;

export type RelayChannelRole = 'client' | 'daemon';

export interface ClientHandshakePending {
  readonly rendezvousId: string;
  readonly daemonStaticPub: Uint8Array;
  readonly ephemeralPrivateKey: CryptoKey;
  readonly ephemeralRawPublicKey: Uint8Array;
  readonly message1: Uint8Array; // 65 bytes
  readonly cipherSuite: RelayCipherSuite;
}

export interface X25519ClientHandshakePending {
  readonly rendezvousId: string;
  readonly daemonStaticPub: Uint8Array; // 32 bytes
  readonly ephemeralPrivateKey: KeyObject;
  readonly ephemeralRawPublicKey: Uint8Array; // 32 bytes
  readonly message1: Uint8Array; // 32 bytes
  readonly cipherSuite: RelayCipherSuite;
}

export interface DerivedHandshakeKeys {
  readonly clientToDaemonKey: CryptoKey;
  readonly daemonToClientKey: CryptoKey;
  readonly confirmKey: CryptoKey;
  readonly clientToDaemonRawKey?: Uint8Array | undefined;
  readonly daemonToClientRawKey?: Uint8Array | undefined;
  readonly confirmRawKey?: Uint8Array | undefined;
  readonly transcriptHash: Uint8Array;
}

async function deriveSessionKeys(params: {
  readonly label: Uint8Array;
  readonly cipherSuite: RelayCipherSuite;
  readonly rendezvousId: string;
  readonly clientEphemeralPub: Uint8Array;
  readonly daemonEphemeralPub: Uint8Array;
  readonly daemonStaticPub: Uint8Array;
  readonly dhEe: Uint8Array;
  readonly dhSe: Uint8Array;
}): Promise<DerivedHandshakeKeys> {
  const ridBytes = new TextEncoder().encode(params.rendezvousId);
  const suiteLabel = concatBytes(params.label, new TextEncoder().encode(`/${params.cipherSuite}`));
  const transcriptHash = sha256Bytes(
    concatBytes(
      suiteLabel,
      ridBytes,
      params.clientEphemeralPub,
      params.daemonEphemeralPub,
      params.daemonStaticPub,
    ),
  );
  const ikm = concatBytes(params.dhEe, params.dhSe);
  let keyBlock: Uint8Array | undefined;
  let clientToDaemonRawKey: Uint8Array | undefined;
  let daemonToClientRawKey: Uint8Array | undefined;
  let confirmRawKey: Uint8Array | undefined;
  try {
    keyBlock = await hkdfSha256(ikm, transcriptHash, suiteLabel, 96);
    clientToDaemonRawKey = new Uint8Array(keyBlock.subarray(0, 32));
    daemonToClientRawKey = new Uint8Array(keyBlock.subarray(32, 64));
    confirmRawKey = new Uint8Array(keyBlock.subarray(64, 96));
    const [clientToDaemonKey, daemonToClientKey, confirmKey] = await Promise.all([
      importAesGcmKey(clientToDaemonRawKey),
      importAesGcmKey(daemonToClientRawKey),
      importAesGcmKey(confirmRawKey),
    ]);
    const keepRaw = params.cipherSuite === 'chacha20-poly1305';
    if (!keepRaw) {
      clientToDaemonRawKey.fill(0);
      daemonToClientRawKey.fill(0);
      confirmRawKey.fill(0);
    }
    return {
      clientToDaemonKey,
      daemonToClientKey,
      confirmKey,
      ...(keepRaw ? { clientToDaemonRawKey, daemonToClientRawKey, confirmRawKey } : {}),
      transcriptHash,
    };
  } catch (err) {
    clientToDaemonRawKey?.fill(0);
    daemonToClientRawKey?.fill(0);
    confirmRawKey?.fill(0);
    throw err;
  } finally {
    params.dhEe.fill(0);
    params.dhSe.fill(0);
    ikm.fill(0);
    keyBlock?.fill(0);
  }
}

// ─── P-256 Noise-NK Handshake (v3 canonical) ─────────────────────────────────

export async function initiateRelayHandshake(
  rendezvousId: string,
  daemonStaticPub: Uint8Array,
  cipherSuite: RelayCipherSuite = 'aes-256-gcm',
): Promise<ClientHandshakePending> {
  if (daemonStaticPub.byteLength !== 65 || daemonStaticPub[0] !== 0x04) {
    throw new Error('Invalid daemon static public key for relay handshake');
  }
  const eph = await generateP256EcdhKeyPair();
  return {
    rendezvousId,
    daemonStaticPub,
    ephemeralPrivateKey: eph.privateKey,
    ephemeralRawPublicKey: eph.rawPublicKey,
    message1: eph.rawPublicKey,
    cipherSuite,
  };
}

export async function respondRelayHandshake(
  daemonIdentity: RelayIdentityKeyPair,
  message1: Uint8Array,
  cipherSuite: RelayCipherSuite = 'aes-256-gcm',
): Promise<{ readonly message2: Uint8Array; readonly channel: RelaySecureChannel }> {
  if (message1.byteLength !== 65 || message1[0] !== 0x04) {
    throw new Error('Invalid relay handshake message1 (expected 65-byte uncompressed P-256 key)');
  }
  const clientEphPubKey = await importP256EcdhPublicKey(message1);
  const daemonEph = await generateP256EcdhKeyPair();

  const [dhEe, dhSe] = await Promise.all([
    ecdhSharedSecret(daemonEph.privateKey, clientEphPubKey),
    ecdhSharedSecret(daemonIdentity.ecdhPrivateKey, clientEphPubKey),
  ]);

  const keys = await deriveSessionKeys({
    label: HANDSHAKE_LABEL,
    cipherSuite,
    rendezvousId: daemonIdentity.rendezvousId,
    clientEphemeralPub: message1,
    daemonEphemeralPub: daemonEph.rawPublicKey,
    daemonStaticPub: daemonIdentity.rawPublicKey,
    dhEe,
    dhSe,
  });

  let confirmCiphertext: Uint8Array;
  try {
    confirmCiphertext = cipherSuite === 'chacha20-poly1305'
      ? chacha20Poly1305Encrypt(keys.confirmRawKey!, CONFIRM_NONCE, CONFIRM_PLAINTEXT, keys.transcriptHash)
      : await aesGcmEncrypt(keys.confirmKey, CONFIRM_NONCE, CONFIRM_PLAINTEXT, keys.transcriptHash);
  } catch (err) {
    keys.clientToDaemonRawKey?.fill(0);
    keys.daemonToClientRawKey?.fill(0);
    keys.confirmRawKey?.fill(0);
    throw err;
  } finally {
    keys.confirmRawKey?.fill(0);
  }
  const message2 = concatBytes(daemonEph.rawPublicKey, confirmCiphertext);
  const channel = new RelaySecureChannel(
    'daemon',
    keys.daemonToClientKey,
    keys.clientToDaemonKey,
    keys.transcriptHash,
    {
      cipherSuite,
      ...(keys.daemonToClientRawKey ? { sendRawKey: keys.daemonToClientRawKey } : {}),
      ...(keys.clientToDaemonRawKey ? { recvRawKey: keys.clientToDaemonRawKey } : {}),
    },
  );
  return { message2, channel };
}

export async function completeRelayHandshake(
  pending: ClientHandshakePending,
  message2: Uint8Array,
): Promise<RelaySecureChannel> {
  if (message2.byteLength !== 65 + CONFIRM_PLAINTEXT.byteLength + 16 || message2[0] !== 0x04) {
    throw new Error('Invalid relay handshake message2 length or key format');
  }
  const daemonEphRaw = message2.subarray(0, 65);
  const confirmCiphertext = message2.subarray(65);
  const [daemonEphPubKey, daemonStaticPubKey] = await Promise.all([
    importP256EcdhPublicKey(daemonEphRaw),
    importP256EcdhPublicKey(pending.daemonStaticPub),
  ]);
  const [dhEe, dhSe] = await Promise.all([
    ecdhSharedSecret(pending.ephemeralPrivateKey, daemonEphPubKey),
    ecdhSharedSecret(pending.ephemeralPrivateKey, daemonStaticPubKey),
  ]);

  const keys = await deriveSessionKeys({
    label: HANDSHAKE_LABEL,
    cipherSuite: pending.cipherSuite,
    rendezvousId: pending.rendezvousId,
    clientEphemeralPub: pending.ephemeralRawPublicKey,
    daemonEphemeralPub: daemonEphRaw,
    daemonStaticPub: pending.daemonStaticPub,
    dhEe,
    dhSe,
  });

  let opened: Uint8Array;
  try {
    opened = pending.cipherSuite === 'chacha20-poly1305'
      ? chacha20Poly1305Decrypt(keys.confirmRawKey!, CONFIRM_NONCE, confirmCiphertext, keys.transcriptHash)
      : await aesGcmDecrypt(keys.confirmKey, CONFIRM_NONCE, confirmCiphertext, keys.transcriptHash);
  } catch {
    keys.clientToDaemonRawKey?.fill(0);
    keys.daemonToClientRawKey?.fill(0);
    throw new Error('Relay E2E handshake authentication failed (daemon static key or transcript mismatch)');
  } finally {
    keys.confirmRawKey?.fill(0);
  }
  const openedStr = new TextDecoder().decode(opened);
  if (openedStr !== 'gv-relay-confirm') {
    keys.clientToDaemonRawKey?.fill(0);
    keys.daemonToClientRawKey?.fill(0);
    throw new Error('Relay E2E handshake confirmation tag mismatch');
  }

  return new RelaySecureChannel(
    'client',
    keys.clientToDaemonKey,
    keys.daemonToClientKey,
    keys.transcriptHash,
    {
      cipherSuite: pending.cipherSuite,
      ...(keys.clientToDaemonRawKey ? { sendRawKey: keys.clientToDaemonRawKey } : {}),
      ...(keys.daemonToClientRawKey ? { recvRawKey: keys.daemonToClientRawKey } : {}),
    },
  );
}

// ─── X25519 Noise-NK Handshake (ChaCha20-Poly1305 default) ───────────────────

export function initiateX25519RelayHandshake(
  rendezvousId: string,
  daemonStaticPub32: Uint8Array,
  cipherSuite: RelayCipherSuite = 'chacha20-poly1305',
): X25519ClientHandshakePending {
  if (daemonStaticPub32.byteLength !== 32) {
    throw new Error('Invalid X25519 daemon static public key (expected 32 bytes)');
  }
  const eph = generateX25519KeyPair();
  return {
    rendezvousId,
    daemonStaticPub: daemonStaticPub32,
    ephemeralPrivateKey: eph.privateKey,
    ephemeralRawPublicKey: eph.rawPublicKey,
    message1: eph.rawPublicKey,
    cipherSuite,
  };
}

export async function respondX25519RelayHandshake(
  daemon: { readonly rendezvousId: string; readonly x25519PrivateKey: KeyObject; readonly x25519RawPublicKey: Uint8Array },
  message1: Uint8Array,
  cipherSuite: RelayCipherSuite = 'chacha20-poly1305',
): Promise<{ readonly message2: Uint8Array; readonly channel: RelaySecureChannel }> {
  if (message1.byteLength !== 32) {
    throw new Error('Invalid X25519 relay handshake message1 (expected 32 bytes)');
  }
  const clientEphPub = importX25519PublicKey(message1);
  const daemonEph = generateX25519KeyPair();
  const dhEe = x25519SharedSecret(daemonEph.privateKey, clientEphPub);
  const dhSe = x25519SharedSecret(daemon.x25519PrivateKey, clientEphPub);

  const keys = await deriveSessionKeys({
    label: X25519_HANDSHAKE_LABEL,
    cipherSuite,
    rendezvousId: daemon.rendezvousId,
    clientEphemeralPub: message1,
    daemonEphemeralPub: daemonEph.rawPublicKey,
    daemonStaticPub: daemon.x25519RawPublicKey,
    dhEe,
    dhSe,
  });

  let confirmCiphertext: Uint8Array;
  try {
    confirmCiphertext = cipherSuite === 'chacha20-poly1305'
      ? chacha20Poly1305Encrypt(keys.confirmRawKey!, CONFIRM_NONCE, CONFIRM_PLAINTEXT, keys.transcriptHash)
      : await aesGcmEncrypt(keys.confirmKey, CONFIRM_NONCE, CONFIRM_PLAINTEXT, keys.transcriptHash);
  } catch (err) {
    keys.clientToDaemonRawKey?.fill(0);
    keys.daemonToClientRawKey?.fill(0);
    keys.confirmRawKey?.fill(0);
    throw err;
  } finally {
    keys.confirmRawKey?.fill(0);
  }
  const message2 = concatBytes(daemonEph.rawPublicKey, confirmCiphertext);
  const channel = new RelaySecureChannel(
    'daemon',
    keys.daemonToClientKey,
    keys.clientToDaemonKey,
    keys.transcriptHash,
    {
      cipherSuite,
      ...(keys.daemonToClientRawKey ? { sendRawKey: keys.daemonToClientRawKey } : {}),
      ...(keys.clientToDaemonRawKey ? { recvRawKey: keys.clientToDaemonRawKey } : {}),
    },
  );
  return { message2, channel };
}

export async function completeX25519RelayHandshake(
  pending: X25519ClientHandshakePending,
  message2: Uint8Array,
): Promise<RelaySecureChannel> {
  if (message2.byteLength !== 32 + CONFIRM_PLAINTEXT.byteLength + 16) {
    throw new Error('Invalid X25519 relay handshake message2 length');
  }
  const daemonEphRaw = message2.subarray(0, 32);
  const confirmCiphertext = message2.subarray(32);
  const daemonEphPub = importX25519PublicKey(daemonEphRaw);
  const daemonStaticPub = importX25519PublicKey(pending.daemonStaticPub);
  const dhEe = x25519SharedSecret(pending.ephemeralPrivateKey, daemonEphPub);
  const dhSe = x25519SharedSecret(pending.ephemeralPrivateKey, daemonStaticPub);

  const keys = await deriveSessionKeys({
    label: X25519_HANDSHAKE_LABEL,
    cipherSuite: pending.cipherSuite,
    rendezvousId: pending.rendezvousId,
    clientEphemeralPub: pending.ephemeralRawPublicKey,
    daemonEphemeralPub: daemonEphRaw,
    daemonStaticPub: pending.daemonStaticPub,
    dhEe,
    dhSe,
  });

  let opened: Uint8Array;
  try {
    opened = pending.cipherSuite === 'chacha20-poly1305'
      ? chacha20Poly1305Decrypt(keys.confirmRawKey!, CONFIRM_NONCE, confirmCiphertext, keys.transcriptHash)
      : await aesGcmDecrypt(keys.confirmKey, CONFIRM_NONCE, confirmCiphertext, keys.transcriptHash);
  } catch {
    keys.clientToDaemonRawKey?.fill(0);
    keys.daemonToClientRawKey?.fill(0);
    throw new Error('Relay X25519 E2E handshake authentication failed (daemon static key or transcript mismatch)');
  } finally {
    keys.confirmRawKey?.fill(0);
  }
  if (new TextDecoder().decode(opened) !== 'gv-relay-confirm') {
    keys.clientToDaemonRawKey?.fill(0);
    keys.daemonToClientRawKey?.fill(0);
    throw new Error('Relay X25519 E2E handshake confirmation tag mismatch');
  }

  return new RelaySecureChannel(
    'client',
    keys.clientToDaemonKey,
    keys.daemonToClientKey,
    keys.transcriptHash,
    {
      cipherSuite: pending.cipherSuite,
      ...(keys.clientToDaemonRawKey ? { sendRawKey: keys.clientToDaemonRawKey } : {}),
      ...(keys.daemonToClientRawKey ? { recvRawKey: keys.daemonToClientRawKey } : {}),
    },
  );
}

// ─── Ordered Replay-Resistant AEAD Record Channel ────────────────────────────

function buildRecordNonce(prefix4: Uint8Array, counter: bigint): Uint8Array {
  const nonce = new Uint8Array(12);
  nonce.set(prefix4, 0);
  const view = new DataView(nonce.buffer, nonce.byteOffset, nonce.byteLength);
  view.setBigUint64(4, counter, false);
  return nonce;
}

/**
 * Ordered, replay-resistant AEAD record channel (AES-256-GCM or ChaCha20-Poly1305):
 * Wire record format: `[8-byte big-endian counter][AEAD ciphertext + 16-byte tag]`
 * AAD binds BOTH `transcriptHash` AND the 8-byte counter header on every frame.
 * Strict monotonic receive counter prevents replays, reordering, and silent counter wrap.
 */
export class RelaySecureChannel {
  private sendCounter = 0n;
  private expectedRecvCounter = 0n;
  private readonly sendPrefix: Uint8Array;
  private readonly recvPrefix: Uint8Array;
  readonly cipherSuite: RelayCipherSuite;
  readonly verificationCode: RelayVerificationCode;
  private readonly sendRawKey?: Uint8Array | undefined;
  private readonly recvRawKey?: Uint8Array | undefined;
  private sealQueue: Promise<void> = Promise.resolve();
  private openQueue: Promise<void> = Promise.resolve();
  private isClosed = false;

  constructor(
    readonly role: RelayChannelRole,
    private readonly sendKey: CryptoKey,
    private readonly recvKey: CryptoKey,
    readonly transcriptHash: Uint8Array,
    options?: {
      readonly cipherSuite?: RelayCipherSuite | undefined;
      readonly sendRawKey?: Uint8Array | undefined;
      readonly recvRawKey?: Uint8Array | undefined;
    },
  ) {
    this.sendPrefix = role === 'client' ? C2D_NONCE_PREFIX : D2C_NONCE_PREFIX;
    this.recvPrefix = role === 'client' ? D2C_NONCE_PREFIX : C2D_NONCE_PREFIX;
    this.cipherSuite = options?.cipherSuite ?? 'aes-256-gcm';
    this.sendRawKey = options?.sendRawKey;
    this.recvRawKey = options?.recvRawKey;
    this.verificationCode = deriveRelayVerificationCode(transcriptHash);
  }

  get closed(): boolean {
    return this.isClosed;
  }

  get sendCount(): bigint {
    return this.sendCounter;
  }

  get recvCount(): bigint {
    return this.expectedRecvCounter;
  }

  close(): void {
    this.isClosed = true;
    this.sendRawKey?.fill(0);
    this.recvRawKey?.fill(0);
  }

  seal(plaintext: Uint8Array): Promise<Uint8Array> {
    const run = this.sealQueue.then(() => this.sealLocked(plaintext));
    this.sealQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  private async sealLocked(plaintext: Uint8Array): Promise<Uint8Array> {
    if (this.isClosed) {
      throw new Error('RelaySecureChannel is closed');
    }
    if (this.sendCounter >= MAX_COUNTER) {
      throw new Error('RelaySecureChannel send counter reached hard ceiling; renegotiate handshake');
    }
    const counter = this.sendCounter;
    const header = new Uint8Array(8);
    new DataView(header.buffer).setBigUint64(0, counter, false);
    const nonce = buildRecordNonce(this.sendPrefix, counter);
    const aad = concatBytes(this.transcriptHash, header);
    const ct = this.cipherSuite === 'chacha20-poly1305'
      ? chacha20Poly1305Encrypt(this.requireRawKey(this.sendRawKey, 'send'), nonce, plaintext, aad)
      : await aesGcmEncrypt(this.sendKey, nonce, plaintext, aad);
    if (this.isClosed) {
      throw new Error('RelaySecureChannel is closed');
    }
    this.sendCounter += 1n;
    return concatBytes(header, ct);
  }

  open(record: Uint8Array): Promise<Uint8Array> {
    const run = this.openQueue.then(() => this.openLocked(record));
    this.openQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  private async openLocked(record: Uint8Array): Promise<Uint8Array> {
    if (this.isClosed) {
      throw new Error('RelaySecureChannel is closed');
    }
    if (record.byteLength < 8 + 16) {
      throw new Error('Truncated RelaySecureChannel record');
    }
    const header = record.subarray(0, 8);
    const counter = new DataView(header.buffer, header.byteOffset, 8).getBigUint64(0, false);
    if (counter >= MAX_COUNTER) {
      throw new Error('RelaySecureChannel receive counter exceeded hard ceiling');
    }
    if (counter !== this.expectedRecvCounter) {
      throw new Error(`RelaySecureChannel out-of-order or replayed record (expected ${this.expectedRecvCounter}, got ${counter})`);
    }
    const nonce = buildRecordNonce(this.recvPrefix, counter);
    const aad = concatBytes(this.transcriptHash, header);
    const pt = this.cipherSuite === 'chacha20-poly1305'
      ? chacha20Poly1305Decrypt(this.requireRawKey(this.recvRawKey, 'recv'), nonce, record.subarray(8), aad)
      : await aesGcmDecrypt(this.recvKey, nonce, record.subarray(8), aad);
    if (this.isClosed) {
      throw new Error('RelaySecureChannel is closed');
    }
    this.expectedRecvCounter += 1n;
    return pt;
  }

  private requireRawKey(raw: Uint8Array | undefined, dir: string): Uint8Array {
    if (!raw || raw.byteLength !== 32) {
      throw new Error(`Missing 32-byte raw ${dir} key for ChaCha20-Poly1305 channel`);
    }
    return raw;
  }
}
