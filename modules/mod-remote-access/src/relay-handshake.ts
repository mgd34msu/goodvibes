import type { KeyObject } from 'node:crypto';
import {
  RELAY_CONFIRM_PLAINTEXT,
  RELAY_X25519_HANDSHAKE_LABEL,
  RelaySecureChannel,
  concatBytes,
  deriveRelaySessionKeys,
  sealHandshakeConfirm,
  verifyHandshakeConfirm,
  type RelayCipherSuite,
} from '@goodvibes/relay-protocol';
import {
  generateX25519KeyPair,
  importX25519PublicKey,
  x25519SharedSecret,
} from './relay-crypto.ts';

export {
  RelaySecureChannel,
  completeRawX25519RelayHandshake,
  completeRelayHandshake,
  deriveRelaySessionKeys,
  initiateRawX25519RelayHandshake,
  initiateRelayHandshake,
  respondRawX25519RelayHandshake,
  respondRelayHandshake,
  type ClientHandshakePending,
  type DerivedHandshakeKeys,
  type P256DaemonIdentityPort,
  type RelayChannelRole,
  type X25519RawClientHandshakePending,
  type X25519RawDaemonIdentityPort,
} from '@goodvibes/relay-protocol';

/**
 * Node `KeyObject`-backed X25519 Noise-NK handshake wrappers delegating session key derivation,
 * confirmation sealing/verification, and `RelaySecureChannel` directly to `@goodvibes/relay-protocol`.
 */

export interface X25519ClientHandshakePending {
  readonly rendezvousId: string;
  readonly daemonStaticPub: Uint8Array; // 32 bytes
  readonly ephemeralPrivateKey: KeyObject;
  readonly ephemeralRawPublicKey: Uint8Array; // 32 bytes
  readonly message1: Uint8Array; // 32 bytes
  readonly cipherSuite: RelayCipherSuite;
}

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

  const keys = await deriveRelaySessionKeys({
    label: RELAY_X25519_HANDSHAKE_LABEL,
    cipherSuite,
    rendezvousId: daemon.rendezvousId,
    clientEphemeralPub: message1,
    daemonEphemeralPub: daemonEph.rawPublicKey,
    daemonStaticPub: daemon.x25519RawPublicKey,
    dhEe,
    dhSe,
  });

  const confirmCiphertext = await sealHandshakeConfirm(keys, cipherSuite);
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
  if (message2.byteLength !== 32 + RELAY_CONFIRM_PLAINTEXT.byteLength + 16) {
    throw new Error('Invalid X25519 relay handshake message2 length');
  }
  const daemonEphRaw = message2.subarray(0, 32);
  const confirmCiphertext = message2.subarray(32);
  const daemonEphPub = importX25519PublicKey(daemonEphRaw);
  const daemonStaticPub = importX25519PublicKey(pending.daemonStaticPub);
  const dhEe = x25519SharedSecret(pending.ephemeralPrivateKey, daemonEphPub);
  const dhSe = x25519SharedSecret(pending.ephemeralPrivateKey, daemonStaticPub);

  const keys = await deriveRelaySessionKeys({
    label: RELAY_X25519_HANDSHAKE_LABEL,
    cipherSuite: pending.cipherSuite,
    rendezvousId: pending.rendezvousId,
    clientEphemeralPub: pending.ephemeralRawPublicKey,
    daemonEphemeralPub: daemonEphRaw,
    daemonStaticPub: pending.daemonStaticPub,
    dhEe,
    dhSe,
  });

  await verifyHandshakeConfirm(keys, pending.cipherSuite, confirmCiphertext, 'Relay X25519 E2E handshake');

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
