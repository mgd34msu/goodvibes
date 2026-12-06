// Proves: Cluster config replication refuses raw secret literals and machine-local file://, exec://, vault://, and env:// secret references while allowing canonical replicated refs and non-secret config; and cluster cryptographic envelopes reject tampered ciphertext/tags, wrong recipients, mismatched AAD/context, and wrong key generations.
// Red when: Local secret references or raw credentials leak into replicated cluster config, or tampered/replayed/wrong-generation cluster envelopes are accepted.

import { describe, expect, test } from 'bun:test';
import {
  canonicalReplicatedSecretRef,
  ConfigReplicationPrivacyError,
  isSecretBearingConfigKey,
  localCredentialLiteral,
  publicCredentialPointer,
} from '../platform/src/platform/cluster/config-replication-privacy.ts';
import {
  generateGroupId,
  generateGroupKey,
  generateNodeKeyMaterial,
  openSealedEnvelope,
  sealForMember,
} from '../platform/src/platform/cluster/group-crypto.ts';
import {
  decodeEnvelope,
  encodeEnvelope,
  type ClusterKeyring,
} from '../platform/src/platform/cluster/protocol-envelope.ts';

function flipBase64UrlByte(encoded: string): string {
  const bytes = Buffer.from(encoded, 'base64url');
  bytes[0] = (bytes[0]! ^ 0xff) & 0xff;
  return bytes.toString('base64url');
}

describe('Cluster config replication privacy boundary', () => {
  test('refuses raw secret literals and local file/exec/vault/env refs as public pointers while permitting canonical refs and non-secret config', () => {
    const secretPath = 'surfaces.slack.botToken';
    const otherSecretPath = 'surfaces.discord.botToken';
    const nonSecretPath = 'watchers.recoveryWindowMinutes';

    expect(isSecretBearingConfigKey(secretPath)).toBe(true);
    expect(isSecretBearingConfigKey(nonSecretPath)).toBe(false);

    // Control: canonical goodvibes:// reference for THIS exact secret path (and empty deletion sentinel) are allowed public pointers.
    const canonicalRef = canonicalReplicatedSecretRef(secretPath);
    expect(publicCredentialPointer(secretPath, canonicalRef)).toBe(true);
    expect(publicCredentialPointer(secretPath, '')).toBe(true);
    expect(localCredentialLiteral(secretPath, canonicalRef)).toBeNull();
    expect(localCredentialLiteral(secretPath, '')).toBeNull();

    // Raw literal is NEVER a public pointer for a secret-bearing config key.
    expect(publicCredentialPointer(secretPath, 'raw-secret-material-not-a-pointer')).toBe(false);
    // A canonical pointer belonging to a DIFFERENT secret path is also refused as a public pointer for this path.
    expect(publicCredentialPointer(secretPath, canonicalReplicatedSecretRef(otherSecretPath))).toBe(false);

    // Machine-local secret references (file, exec, env, vaultwarden/bitwarden/1password/bws, and foreign goodvibes://) are refused both as public pointers and by localCredentialLiteral().
    const forbiddenLocalRefs = [
      'goodvibes://secrets/file/%2Fetc%2Fmachine-secret',
      'goodvibes://secrets/exec/op%20read%20item',
      'goodvibes://secrets/env/LOCAL_SLACK_CRED',
      'goodvibes://secrets/vaultwarden/slack-item/password',
      'vaultwarden://slack-item/password',
      'bw://slack-item/password',
      'op://prod/slack/bot-token',
      'bws://secret-id-1/value',
      canonicalReplicatedSecretRef(otherSecretPath),
    ] as const;

    for (const ref of forbiddenLocalRefs) {
      expect(publicCredentialPointer(secretPath, ref), ref).toBe(false);
      expect(() => localCredentialLiteral(secretPath, ref), ref).toThrow(ConfigReplicationPrivacyError);
    }

    // Non-string values on a secret-bearing path also fail closed.
    expect(publicCredentialPointer(secretPath, { nested: 'value' })).toBe(false);
    expect(() => localCredentialLiteral(secretPath, { nested: 'value' })).toThrow(ConfigReplicationPrivacyError);
    expect(() => localCredentialLiteral(secretPath, 42)).toThrow(ConfigReplicationPrivacyError);

    // A raw local literal is only handed to the sealing operation (never treated as a public pointer).
    expect(localCredentialLiteral(secretPath, 'local-plaintext-to-seal')).toBe('local-plaintext-to-seal');
  });
});

describe('Cluster sealed envelope and generation-authenticated datagram crypto', () => {
  test('opens valid sealed envelopes and fails closed on tampered ciphertext/tag/iv, wrong recipient, mismatched context AAD, and wrong key generation', () => {
    const recipient = generateNodeKeyMaterial();
    const otherMember = generateNodeKeyMaterial();
    const context = 'goodvibes-cluster-secret-v1:surfaces.slack.botToken';
    const plaintext = 'sealed-group-payload-alpha';

    // 1. Valid sealed envelope opens for the intended recipient under the matching context.
    const sealed = sealForMember(recipient.agreement.publicKey, plaintext, context);
    expect(openSealedEnvelope(recipient.agreement, sealed, context)).toBe(plaintext);

    // 2. Tampered ciphertext fails closed.
    expect(
      openSealedEnvelope(recipient.agreement, { ...sealed, data: flipBase64UrlByte(sealed.data) }, context),
    ).toBeNull();

    // 3. Tampered authentication tag fails closed.
    expect(
      openSealedEnvelope(recipient.agreement, { ...sealed, tag: flipBase64UrlByte(sealed.tag) }, context),
    ).toBeNull();

    // 4. Tampered IV fails closed.
    expect(
      openSealedEnvelope(recipient.agreement, { ...sealed, iv: flipBase64UrlByte(sealed.iv) }, context),
    ).toBeNull();

    // 5. Wrong recipient keypair fails closed.
    expect(openSealedEnvelope(otherMember.agreement, sealed, context)).toBeNull();

    // 6. Replayed envelope under a mismatched context (HKDF domain separation / AAD) fails closed.
    expect(
      openSealedEnvelope(recipient.agreement, sealed, 'goodvibes-cluster-secret-v1:surfaces.discord.botToken'),
    ).toBeNull();
    expect(
      openSealedEnvelope(recipient.agreement, sealed, 'goodvibes-cluster-authority-v1'),
    ).toBeNull();

    // 7. Generation-keyed cluster datagrams accept current generation and fail closed on wrong/retired generation or tampered body.
    const groupId = generateGroupId();
    const gen1Key = generateGroupKey();
    const gen2Key = generateGroupKey();
    const gen3Key = generateGroupKey();

    const senderGen1: ClusterKeyring = {
      groupId,
      currentGeneration: 1,
      keyForGeneration: (gen) => (gen === 1 ? gen1Key : null),
      acceptedGenerations: () => [1],
    };
    const receiverGen3: ClusterKeyring = {
      groupId,
      currentGeneration: 3,
      keyForGeneration: (gen) => (gen === 3 ? gen3Key : gen === 2 ? gen2Key : null),
      acceptedGenerations: () => [3, 2],
    };
    const senderGen3: ClusterKeyring = receiverGen3;

    const validWire = encodeEnvelope(
      { type: 'HEARTBEAT', nodeId: 'node-a', nodeVersion: '3.10.0', seq: 7, ts: 1_700_000_000_000, body: { role: 'leader' } },
      senderGen3,
    );
    const decodedValid = decodeEnvelope(validWire, receiverGen3);
    expect(decodedValid.rejected).toBeNull();
    expect(decodedValid.envelope?.keyGen).toBe(3);

    // Retired generation (gen 1 when receiver only accepts [3, 2]) fails closed.
    const retiredWire = encodeEnvelope(
      { type: 'HEARTBEAT', nodeId: 'node-a', nodeVersion: '3.10.0', seq: 8, ts: 1_700_000_000_000, body: { role: 'leader' } },
      senderGen1,
    );
    const decodedRetired = decodeEnvelope(retiredWire, receiverGen3);
    expect(decodedRetired.envelope).toBeNull();
    expect(decodedRetired.rejected).toBe('generation-not-accepted');

    // Forged generation claim (signed with gen1Key, header rewritten to claim gen 3) fails closed.
    const rewrittenGen = JSON.stringify({ ...(JSON.parse(retiredWire) as Record<string, unknown>), keyGen: 3 });
    const decodedWrongKey = decodeEnvelope(rewrittenGen, receiverGen3);
    expect(decodedWrongKey.envelope).toBeNull();
    expect(decodedWrongKey.rejected).toBe('signature-did-not-verify');

    // Tampered body on a valid gen-3 envelope fails closed.
    const tamperedBody = JSON.stringify({
      ...(JSON.parse(validWire) as Record<string, unknown>),
      body: { role: 'hijacked' },
    });
    const decodedTampered = decodeEnvelope(tamperedBody, receiverGen3);
    expect(decodedTampered.envelope).toBeNull();
    expect(decodedTampered.rejected).toBe('signature-did-not-verify');
  });
});
