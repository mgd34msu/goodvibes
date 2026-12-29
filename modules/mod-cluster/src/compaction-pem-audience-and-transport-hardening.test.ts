import { createHash, createSign, generateKeyPairSync } from 'node:crypto';
import * as tls from 'node:tls';
import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import {
  authorityEntryKey,
  buildSignedAuthorityDelta,
  compactAuthorityWithStats,
  isEffectivelyRevoked,
  isValidAuthorityEntry,
  issueAuthorityEntry,
  revokeAuthorityEntry,
  verifyAndApplyAuthorityDelta,
  type AuthorityDocument,
} from './authority-record.ts';
import { FakeClusterClock } from './clock.ts';
import { classifyConfigPath } from './config-replication.ts';
import { clusterRoleGate, clusterRoleSurface, ElectionNode, surfaceIdFor, type ElectionMessage } from './election.ts';
import {
  CLUSTER_GROUP_MATERIAL_SECRET_KEY,
  generateGroupId,
  generateNodeKeyBundle,
  generateSymmetricGroupKey,
  isValidEd25519KeyPair,
  isValidEd25519PublicPem,
  isValidX25519KeyPair,
  isValidX25519PublicPem,
  keyCommitment,
  sameEd25519PublicKey,
  sameX25519PublicKey,
} from './group-crypto.ts';
import {
  buildRecipientAgreementKeyDigests,
  compareCodeUnits,
  computeActiveAudienceDigest,
  computeAudienceDigestFromMap,
  computeRevokedMembersDigest,
} from './mesh-framing.ts';
import { ClusterGroupRuntime } from './mesh-group-runtime.ts';
import { MemoryClusterMesh, PinnedTlsWebSocket, WsMeshTransport } from './mesh-peer-link.ts';
import {
  createEphemeralClusterSecretStore,
  MAX_PEER_WRITE_BUFFER_BYTES,
  MAX_PRE_AUTH_CHALLENGES_PER_OUTBOUND_CONN,
  type ClusterTransport,
  type WsLikeSocket,
} from './mesh-types.ts';
import { ClusterKeyring } from './protocol-envelope.ts';

function derLen(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len]);
  if (len <= 0xff) return Buffer.from([0x81, len]);
  return Buffer.from([0x82, (len >> 8) & 0xff, len & 0xff]);
}

function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLen(content.byteLength), content]);
}

function derSeq(items: readonly Buffer[]): Buffer {
  return derTag(0x30, Buffer.concat(items));
}

function derOid(bytes: readonly number[]): Buffer {
  return derTag(0x06, Buffer.from(bytes));
}

function derInt(value: Buffer): Buffer {
  const prefixed = (value[0]! & 0x80) !== 0 ? Buffer.concat([Buffer.from([0x00]), value]) : value;
  return derTag(0x02, prefixed);
}

function derBitString(bytes: Buffer): Buffer {
  return derTag(0x03, Buffer.concat([Buffer.from([0x00]), bytes]));
}

function derUtcTime(date: Date): Buffer {
  const pad = (n: number): string => String(n).padStart(2, '0');
  const yy = pad(date.getUTCFullYear() % 100);
  const mm = pad(date.getUTCMonth() + 1);
  const dd = pad(date.getUTCDate());
  const hh = pad(date.getUTCHours());
  const mi = pad(date.getUTCMinutes());
  const ss = pad(date.getUTCSeconds());
  return derTag(0x17, Buffer.from(`${yy}${mm}${dd}${hh}${mi}${ss}Z`, 'ascii'));
}

function generateLoopbackSelfSignedCert(): { readonly key: string; readonly cert: string } {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const sha256WithRsaOid = derSeq([
    derOid([0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b]),
    Buffer.from([0x05, 0x00]),
  ]);
  const cnAttr = derSeq([
    derOid([0x55, 0x04, 0x03]),
    derTag(0x0c, Buffer.from('localhost', 'utf8')),
  ]);
  const name = derSeq([derTag(0x31, cnAttr)]);
  const now = new Date();
  const notBefore = new Date(now.getTime() - 60_000);
  const notAfter = new Date(now.getTime() + 24 * 60 * 60 * 1000);
  const sanExtValue = derSeq([
    derTag(0x82, Buffer.from('localhost', 'ascii')),
    derTag(0x87, Buffer.from([127, 0, 0, 1])),
  ]);
  const sanExt = derSeq([
    derOid([0x55, 0x1d, 0x11]),
    derTag(0x04, sanExtValue),
  ]);
  const tbsCert = derSeq([
    derTag(0xa0, derInt(Buffer.from([0x02]))),
    derInt(Buffer.from([0x01, 0x02, 0x03, 0x04])),
    sha256WithRsaOid,
    name,
    derSeq([derUtcTime(notBefore), derUtcTime(notAfter)]),
    name,
    Buffer.from(publicKey),
    derTag(0xa3, derSeq([sanExt])),
  ]);
  const signer = createSign('RSA-SHA256');
  signer.update(tbsCert);
  const sig = signer.sign(privateKey);
  const certDer = derSeq([tbsCert, sha256WithRsaOid, derBitString(sig)]);
  const b64 = certDer.toString('base64').replace(/(.{64})/g, '$1\n').trim();
  const cert = `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`;
  return { key: privateKey, cert };
}

function makeUnmaskedServerWsFrame(opcode: number, payload: Buffer, fin = true): Buffer {
  const b0 = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
  if (payload.byteLength < 126) {
    return Buffer.concat([Buffer.from([b0, payload.byteLength]), payload]);
  }
  const hdr = Buffer.alloc(4);
  hdr[0] = b0;
  hdr[1] = 126;
  hdr.writeUInt16BE(payload.byteLength, 2);
  return Buffer.concat([hdr, payload]);
}

function createFakeWsLikeSocket(): {
  readonly ws: WsLikeSocket;
  readonly sent: string[];
  readonly isClosed: () => boolean;
  readonly emitOpen: () => void;
  readonly emitMessage: (raw: string) => void;
  readonly emitClose: () => void;
} {
  let state = 1;
  const sent: string[] = [];
  const listeners = new Map<string, Set<(ev: { readonly data?: unknown }) => void>>();
  const emit = (type: string, ev: { readonly data?: unknown } = {}): void => {
    for (const fn of [...(listeners.get(type) ?? [])]) {
      fn(ev);
    }
  };
  const ws: WsLikeSocket = {
    get readyState(): number {
      return state;
    },
    get bufferedAmount(): number {
      return 0;
    },
    addEventListener(type, listener): void {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(listener);
    },
    send(data: string): void {
      sent.push(data);
    },
    close(): void {
      if (state === 3) return;
      state = 3;
      emit('close');
    },
  };
  return {
    ws,
    sent,
    isClosed: () => state === 3,
    emitOpen: () => {
      state = 1;
      emit('open');
    },
    emitMessage: (raw: string) => emit('message', { data: raw }),
    emitClose: () => {
      state = 3;
      emit('close');
    },
  };
}

describe('Cluster authority compaction, PEM binding, audience ordering & transport hardening', () => {
  test('authority compaction prevents cascade-revoked child resurrection (single-hop, multi-hop & non-compactable parent guard)', () => {
    const keysA = generateNodeKeyBundle();
    const keysB = generateNodeKeyBundle();
    const groupId = generateGroupId();
    const t0 = 1_770_000_000_000;

    let baseDoc: AuthorityDocument = { groupId, entries: {} };
    baseDoc = issueAuthorityEntry(baseDoc, {
      kind: 'member',
      id: 'node-a',
      origin: 'node-a',
      state: {
        nodeId: 'node-a',
        identityPublicPem: keysA.identityPublicPem,
        agreementPublicPem: keysA.agreementPublicPem,
      },
    });
    baseDoc = issueAuthorityEntry(baseDoc, {
      kind: 'member',
      id: 'node-b',
      origin: 'node-a',
      state: {
        nodeId: 'node-b',
        identityPublicPem: keysB.identityPublicPem,
        agreementPublicPem: keysB.agreementPublicPem,
      },
    });

    // 1. Non-compactable security-bearing kinds MUST NOT declare compactable parents
    expect(() =>
      issueAuthorityEntry(baseDoc, {
        kind: 'device-token',
        id: 'tok-bad',
        origin: 'node-a',
        parentKey: 'job:p1',
        state: { label: 'bad' },
      }),
    ).toThrow(/invalid parentKey/i);
    expect(
      isValidAuthorityEntry({
        kind: 'passkey',
        id: 'pk-bad',
        revision: 1,
        origin: 'node-a',
        parentKey: 'job:p1',
        state: {},
      }),
    ).toBe(false);
    expect(
      isValidAuthorityEntry({
        kind: 'device-token',
        id: 'tok-ok',
        revision: 1,
        origin: 'node-a',
        parentKey: 'user:u1',
        state: {},
      }),
    ).toBe(true);

    // 2. Node A compacts an old revoked job:p1 and advances horizon
    let docA = issueAuthorityEntry(baseDoc, {
      kind: 'job',
      id: 'p1',
      origin: 'node-a',
      createdAt: t0,
      state: { v: 1 },
    });
    docA = revokeAuthorityEntry(docA, {
      kind: 'job',
      id: 'p1',
      origin: 'node-a',
      reason: 'done',
      at: t0 + 1_000,
    });
    const retentionMs = 7 * 24 * 60 * 60 * 1000;
    const afterRetention = t0 + retentionMs + 60_000;
    const compactedA = compactAuthorityWithStats(docA, retentionMs, afterRetention);
    expect(compactedA.compactedCount).toBe(1);
    expect(compactedA.doc.entries[authorityEntryKey('job', 'p1')]).toBeUndefined();
    const horizon = compactedA.recommendedHorizonMs;
    expect(horizon).toBeGreaterThan(t0 + 1_000);

    // 3. Node B holds both job:p1 (revoked <= horizon) and child job:c1 (createdAt > horizon, non-revoked)
    const docBWithChild = issueAuthorityEntry(
      issueAuthorityEntry(baseDoc, {
        kind: 'job',
        id: 'p1',
        origin: 'node-a',
        createdAt: t0,
        state: { v: 1 },
      }),
      {
        kind: 'job',
        id: 'c1',
        origin: 'node-b',
        createdAt: horizon + 5_000,
        parentKey: 'job:p1',
        state: { child: true },
      },
    );
    const docBRevokedParent = revokeAuthorityEntry(docBWithChild, {
      kind: 'job',
      id: 'p1',
      origin: 'node-a',
      reason: 'done',
      at: t0 + 1_000,
    });
    const deltaSingleHop = buildSignedAuthorityDelta({
      groupId,
      senderNodeId: 'node-b',
      senderIdentityPrivatePem: keysB.identityPrivatePem,
      entries: [
        docBRevokedParent.entries[authorityEntryKey('job', 'p1')]!,
        docBRevokedParent.entries[authorityEntryKey('job', 'c1')]!,
      ],
      issuedAt: horizon + 10_000,
    });
    const resSingleHop = verifyAndApplyAuthorityDelta({
      doc: compactedA.doc,
      delta: deltaSingleHop,
      senderKeys: {
        identityPublicPem: keysB.identityPublicPem,
        agreementPublicPem: keysB.agreementPublicPem,
      },
      localNodeId: 'node-a',
      localAgreementPrivatePem: keysA.agreementPrivatePem,
      localCompactionHorizonMs: horizon,
      nowMs: horizon + 10_000,
    });
    expect(resSingleHop.ok).toBe(true);
    expect(resSingleHop.doc.entries[authorityEntryKey('job', 'p1')]?.revoked).toBeDefined();
    expect(isEffectivelyRevoked(resSingleHop.doc, 'job', 'c1')).toBe(true);

    // 4. Multi-hop chain: local doc has active job:c2 -> job:p2; incoming delta has unrevoked job:p2 (<= horizon) -> revoked job:gp2 (<= horizon)
    const docAWithLocalChild = issueAuthorityEntry(compactedA.doc, {
      kind: 'job',
      id: 'c2',
      origin: 'node-a',
      createdAt: horizon + 5_000,
      parentKey: 'job:p2',
      state: { leaf: true },
    });
    const deltaMultiHop = buildSignedAuthorityDelta({
      groupId,
      senderNodeId: 'node-b',
      senderIdentityPrivatePem: keysB.identityPrivatePem,
      entries: [
        {
          kind: 'job',
          id: 'gp2',
          revision: 2,
          origin: 'node-b',
          createdAt: t0,
          state: {},
          revoked: { at: t0 + 500, revokedBy: 'node-b', reason: 'expired' },
        },
        {
          kind: 'job',
          id: 'p2',
          revision: 1,
          origin: 'node-b',
          createdAt: t0 + 100,
          parentKey: 'job:gp2',
          state: {},
        },
      ],
      issuedAt: horizon + 10_000,
    });
    const resMultiHop = verifyAndApplyAuthorityDelta({
      doc: docAWithLocalChild,
      delta: deltaMultiHop,
      senderKeys: {
        identityPublicPem: keysB.identityPublicPem,
        agreementPublicPem: keysB.agreementPublicPem,
      },
      localNodeId: 'node-a',
      localAgreementPrivatePem: keysA.agreementPrivatePem,
      localCompactionHorizonMs: horizon,
      nowMs: horizon + 10_000,
    });
    expect(resMultiHop.ok).toBe(true);
    expect(isEffectivelyRevoked(resMultiHop.doc, 'job', 'c2')).toBe(true);
    expect(isEffectivelyRevoked(resMultiHop.doc, 'job', 'p2')).toBe(true);

    // 5. Under active compaction horizon, non-revoked incoming child referencing missing compactable parent fails closed
    const deltaOrphanChild = buildSignedAuthorityDelta({
      groupId,
      senderNodeId: 'node-b',
      senderIdentityPrivatePem: keysB.identityPrivatePem,
      entries: [
        {
          kind: 'job',
          id: 'c3',
          revision: 1,
          origin: 'node-b',
          createdAt: horizon + 5_000,
          parentKey: 'job:compacted-parent',
          state: {},
        },
      ],
      issuedAt: horizon + 10_000,
    });
    const resOrphan = verifyAndApplyAuthorityDelta({
      doc: compactedA.doc,
      delta: deltaOrphanChild,
      senderKeys: {
        identityPublicPem: keysB.identityPublicPem,
        agreementPublicPem: keysB.agreementPublicPem,
      },
      localNodeId: 'node-a',
      localAgreementPrivatePem: keysA.agreementPrivatePem,
      localCompactionHorizonMs: horizon,
      nowMs: horizon + 10_000,
    });
    expect(resOrphan.ok).toBe(false);
    expect(resOrphan.reason).toMatch(/missing compactable parent/i);
  });

  test('strict canonical Curve25519 PEM encoding rejects CRLF/trimmed/wrapped variants and prevents false self-revocation', async () => {
    const keysA = generateNodeKeyBundle();
    const keysB = generateNodeKeyBundle();

    const toCrlf = (pem: string): string => pem.replace(/\n/g, '\r\n');
    const toWrapped = (pem: string): string => {
      const lines = pem.trim().split('\n');
      const body = lines[1]!;
      return `${lines[0]}\n${body.slice(0, 32)}\n${body.slice(32)}\n${lines[2]}\n`;
    };

    expect(isValidEd25519PublicPem(keysB.identityPublicPem)).toBe(true);
    expect(isValidEd25519PublicPem(keysB.identityPublicPem.trim())).toBe(false);
    expect(isValidEd25519PublicPem(toCrlf(keysB.identityPublicPem))).toBe(false);
    expect(isValidEd25519PublicPem(toWrapped(keysB.identityPublicPem))).toBe(false);

    expect(isValidX25519PublicPem(keysB.agreementPublicPem)).toBe(true);
    expect(isValidX25519PublicPem(keysB.agreementPublicPem.trim())).toBe(false);
    expect(isValidX25519PublicPem(toCrlf(keysB.agreementPublicPem))).toBe(false);
    expect(isValidX25519PublicPem(toWrapped(keysB.agreementPublicPem))).toBe(false);

    expect(isValidEd25519KeyPair(keysB.identityPublicPem, toCrlf(keysB.identityPrivatePem))).toBe(false);
    expect(isValidX25519KeyPair(keysB.agreementPublicPem, toWrapped(keysB.agreementPrivatePem))).toBe(false);

    expect(sameEd25519PublicKey(keysB.identityPublicPem, keysB.identityPublicPem)).toBe(true);
    expect(sameEd25519PublicKey(keysB.identityPublicPem, keysA.identityPublicPem)).toBe(false);
    expect(sameEd25519PublicKey(keysB.identityPublicPem, toCrlf(keysB.identityPublicPem))).toBe(false);
    expect(sameX25519PublicKey(keysB.agreementPublicPem, keysB.agreementPublicPem)).toBe(true);
    expect(sameX25519PublicKey(keysB.agreementPublicPem, keysA.agreementPublicPem)).toBe(false);

    // End-to-end: re-admitting active node-b with CRLF PEM MUST fail with INVALID_CANDIDATE_KEYS without revoking node-b
    const dbA = new Database(':memory:');
    const dbB = new Database(':memory:');
    const mesh = new MemoryClusterMesh();
    const clock = new FakeClusterClock(1_770_000_000_000);
    const nodeA = new ClusterGroupRuntime({
      db: dbA,
      nodeId: 'node-a',
      label: 'A',
      version: '4.0.0',
      secretStore: createEphemeralClusterSecretStore(),
      clock,
      transport: mesh.attach('node-a'),
    });
    const nodeB = new ClusterGroupRuntime({
      db: dbB,
      nodeId: 'node-b',
      label: 'B',
      version: '4.0.0',
      secretStore: createEphemeralClusterSecretStore(),
      clock,
      transport: mesh.attach('node-b'),
    });
    try {
      const created = await nodeA.createGroup({ name: 'Canonical PEM Cluster' });
      const admitOk = await nodeA.admitMember({
        candidateNodeId: 'node-b',
        candidateLabel: 'B',
        candidateVersion: '4.0.0',
        candidatePublicKeys: {
          identityPublicPem: keysB.identityPublicPem,
          agreementPublicPem: keysB.agreementPublicPem,
        },
        joinKey: created.joinKey,
      });
      expect(admitOk.ok).toBe(true);
      if (!admitOk.ok) throw new Error(admitOk.reason);
      expect(nodeB.joinFromAdmissionBundle({ nodeKeys: keysB, bundle: admitOk.bundle }).ok).toBe(true);

      const crlfReadmit = await nodeA.admitMember({
        candidateNodeId: 'node-b',
        candidateLabel: 'B',
        candidateVersion: '4.0.0',
        candidatePublicKeys: {
          identityPublicPem: toCrlf(keysB.identityPublicPem),
          agreementPublicPem: toCrlf(keysB.agreementPublicPem),
        },
        joinKey: created.joinKey,
      });
      expect(crlfReadmit.ok).toBe(false);
      if (!crlfReadmit.ok) {
        expect(crlfReadmit.code).toBe('INVALID_CANDIDATE_KEYS');
      }
      expect(nodeA.getStatus().keyGeneration).toBe(1);
      expect(nodeB.isMemberRevoked('node-b')).toBe(false);
    } finally {
      await nodeA.dispose();
      await nodeB.dispose();
      dbA.close();
      dbB.close();
    }
  });

  test('recipientAudienceDigest, buildRecipientAgreementKeyDigests, and listMembers use deterministic UTF-16 code-unit sorting independent of localeCompare', async () => {
    const keysAA = generateNodeKeyBundle();
    const keysB = generateNodeKeyBundle();

    expect(compareCodeUnits('gvnode_aa0001', 'gvnode_b00001')).toBe(-1);
    expect(compareCodeUnits('gvnode_b00001', 'gvnode_aa0001')).toBe(1);
    expect(compareCodeUnits('gvnode_AA0001', 'gvnode_aa0001')).toBe(-1);

    const membersForward = [
      { nodeId: 'gvnode_aa0001', agreementPublicPem: keysAA.agreementPublicPem },
      { nodeId: 'gvnode_b00001', agreementPublicPem: keysB.agreementPublicPem },
    ];
    const membersReverse = [...membersForward].reverse();

    const baselineDigest = computeActiveAudienceDigest(membersForward);
    expect(computeActiveAudienceDigest(membersReverse)).toBe(baselineDigest);

    // Temporarily invert String.prototype.localeCompare (simulating da-DK where 'aa' sorts after 'b')
    const origLocaleCompare = String.prototype.localeCompare;
    try {
      String.prototype.localeCompare = function (that: string): number {
        const s = String(this);
        if (s.includes('_aa') && that.includes('_b')) return 1;
        if (s.includes('_b') && that.includes('_aa')) return -1;
        return origLocaleCompare.call(s, that);
      };

      const digests = buildRecipientAgreementKeyDigests(membersReverse);
      expect(Object.keys(digests)).toEqual(['gvnode_aa0001', 'gvnode_b00001']);
      expect(computeAudienceDigestFromMap(digests)).toBe(baselineDigest);
      expect(computeActiveAudienceDigest(membersReverse)).toBe(baselineDigest);

      const db = new Database(':memory:');
      const node = new ClusterGroupRuntime({
        db,
        nodeId: 'gvnode_b00001',
        label: 'B',
        version: '4.0.0',
        secretStore: createEphemeralClusterSecretStore(),
        clock: new FakeClusterClock(1_770_000_000_000),
      });
      try {
        const created = await node.createGroup({ name: 'Locale Cluster' });
        const admit = await node.admitMember({
          candidateNodeId: 'gvnode_aa0001',
          candidateLabel: 'AA',
          candidateVersion: '4.0.0',
          candidatePublicKeys: {
            identityPublicPem: keysAA.identityPublicPem,
            agreementPublicPem: keysAA.agreementPublicPem,
          },
          joinKey: created.joinKey,
        });
        expect(admit.ok).toBe(true);
        expect(node.listMembers().map((m) => m.nodeId)).toEqual(['gvnode_aa0001', 'gvnode_b00001']);
      } finally {
        await node.dispose();
        db.close();
      }
    } finally {
      String.prototype.localeCompare = origLocaleCompare;
    }
  });

  test('terminal authority revocations and config deletions reaching Number.MAX_SAFE_INTEGER are accepted across delta sync, config replication, and admission join', async () => {
    const dbA = new Database(':memory:');
    const dbB = new Database(':memory:');
    const dbD = new Database(':memory:');
    const mesh = new MemoryClusterMesh();
    const clock = new FakeClusterClock(1_770_000_000_000);
    const storeA = createEphemeralClusterSecretStore();
    const storeB = createEphemeralClusterSecretStore();
    const storeD = createEphemeralClusterSecretStore();

    const nodeA = new ClusterGroupRuntime({
      db: dbA,
      nodeId: 'node-a',
      label: 'A',
      version: '4.0.0',
      secretStore: storeA,
      clock,
      transport: mesh.attach('node-a'),
    });
    const nodeB = new ClusterGroupRuntime({
      db: dbB,
      nodeId: 'node-b',
      label: 'B',
      version: '4.0.0',
      secretStore: storeB,
      clock,
      transport: mesh.attach('node-b'),
    });
    const nodeD = new ClusterGroupRuntime({
      db: dbD,
      nodeId: 'node-d',
      label: 'D',
      version: '4.0.0',
      secretStore: storeD,
      clock,
      transport: mesh.attach('node-d'),
    });

    try {
      const created = await nodeA.createGroup({ name: 'MaxRev Cluster' });
      const keysB = generateNodeKeyBundle();
      const admitB = await nodeA.admitMember({
        candidateNodeId: 'node-b',
        candidateLabel: 'B',
        candidateVersion: '4.0.0',
        candidatePublicKeys: {
          identityPublicPem: keysB.identityPublicPem,
          agreementPublicPem: keysB.agreementPublicPem,
        },
        joinKey: created.joinKey,
      });
      expect(admitB.ok).toBe(true);
      if (!admitB.ok) throw new Error(admitB.reason);
      expect(nodeB.joinFromAdmissionBundle({ nodeKeys: keysB, bundle: admitB.bundle }).ok).toBe(true);

      // Seed both nodes with an authority entry and a config entry at MAX_SAFE_INTEGER - 1
      nodeA.mutateAuthority({
        action: 'issue',
        kind: 'device-token',
        id: 'tok-max',
        state: { label: 'edge' },
      });
      nodeA.setReplicatedConfig('automation.maxEdge', 'initial');
      expect(nodeB.getAuthorityDocument()!.entries[authorityEntryKey('device-token', 'tok-max')]).toBeDefined();
      expect(nodeB.getConfigReplica().entries['automation.maxEdge']?.value).toBe('initial');

      const nearMax = Number.MAX_SAFE_INTEGER - 1;
      for (const db of [dbA, dbB]) {
        const authRow = db
          .query<{ entry_json: string }, [string]>('SELECT entry_json FROM mod_cluster_authority WHERE entry_key = ?')
          .get(authorityEntryKey('device-token', 'tok-max'))!;
        const parsedAuth = JSON.parse(authRow.entry_json) as Record<string, unknown>;
        parsedAuth.revision = nearMax;
        db.query('UPDATE mod_cluster_authority SET entry_json = ? WHERE entry_key = ?').run(
          JSON.stringify(parsedAuth),
          authorityEntryKey('device-token', 'tok-max'),
        );

        const cfgRow = db
          .query<{ entry_json: string }, [string]>('SELECT entry_json FROM mod_cluster_config_replica WHERE path = ?')
          .get('automation.maxEdge')!;
        const parsedCfg = JSON.parse(cfgRow.entry_json) as Record<string, unknown>;
        parsedCfg.revision = nearMax;
        db.query('UPDATE mod_cluster_config_replica SET entry_json = ? WHERE path = ?').run(
          JSON.stringify(parsedCfg),
          'automation.maxEdge',
        );
      }

      // Reload runtimes from SQLite so in-memory state reflects nearMax
      await nodeA.dispose();
      await nodeB.dispose();
      const mesh2 = new MemoryClusterMesh();
      const nodeA2 = new ClusterGroupRuntime({
        db: dbA,
        nodeId: 'node-a',
        label: 'A',
        version: '4.0.0',
        secretStore: storeA,
        clock,
        transport: mesh2.attach('node-a'),
      });
      const nodeB2 = new ClusterGroupRuntime({
        db: dbB,
        nodeId: 'node-b',
        label: 'B',
        version: '4.0.0',
        secretStore: storeB,
        clock,
        transport: mesh2.attach('node-b'),
      });
      try {
        // Terminal authority revocation reaching MAX_SAFE_INTEGER MUST apply on nodeB2
        const revDelta = nodeA2.mutateAuthority({
          action: 'revoke',
          kind: 'device-token',
          id: 'tok-max',
          reason: 'terminal-revoke',
        });
        expect(nodeA2.getAuthorityDocument()!.entries[authorityEntryKey('device-token', 'tok-max')]?.revision).toBe(
          Number.MAX_SAFE_INTEGER,
        );
        expect(isEffectivelyRevoked(nodeB2.getAuthorityDocument()!, 'device-token', 'tok-max')).toBe(true);
        expect(nodeB2.getAuthorityDocument()!.entries[authorityEntryKey('device-token', 'tok-max')]?.revision).toBe(
          Number.MAX_SAFE_INTEGER,
        );
        expect(Object.keys(revDelta.entries).length).toBeGreaterThan(0);

        // Terminal config deletion reaching MAX_SAFE_INTEGER MUST replicate to nodeB2
        nodeA2.setReplicatedConfig('automation.maxEdge', undefined, true);
        expect(nodeA2.getConfigReplica().entries['automation.maxEdge']?.revision).toBe(Number.MAX_SAFE_INTEGER);
        expect(nodeB2.getConfigReplica().entries['automation.maxEdge']?.deleted).toBe(true);
        expect(nodeB2.getConfigReplica().entries['automation.maxEdge']?.revision).toBe(Number.MAX_SAFE_INTEGER);

        // New member joining via admission bundle MUST succeed with terminal MAX_SAFE_INTEGER tombstones
        const keysD = generateNodeKeyBundle();
        const admitD = await nodeA2.admitMember({
          candidateNodeId: 'node-d',
          candidateLabel: 'D',
          candidateVersion: '4.0.0',
          candidatePublicKeys: {
            identityPublicPem: keysD.identityPublicPem,
            agreementPublicPem: keysD.agreementPublicPem,
          },
          joinKey: created.joinKey,
        });
        expect(admitD.ok).toBe(true);
        if (!admitD.ok) throw new Error(admitD.reason);
        const joinD = nodeD.joinFromAdmissionBundle({ nodeKeys: keysD, bundle: admitD.bundle });
        expect(joinD.ok).toBe(true);

        // Non-terminal (non-deleted) config update at MAX_SAFE_INTEGER MUST STILL be rejected on join
        const tamperedBundle = {
          ...admitD.bundle,
          configSnapshot: {
            entries: {
              ...admitD.bundle.configSnapshot.entries,
              'automation.maxEdge': {
                ...admitD.bundle.configSnapshot.entries['automation.maxEdge']!,
                deleted: false,
                value: 'forged-active',
              },
            },
          },
        };
        const dbE = new Database(':memory:');
        const nodeE = new ClusterGroupRuntime({
          db: dbE,
          nodeId: 'node-d',
          label: 'D',
          version: '4.0.0',
          secretStore: createEphemeralClusterSecretStore(),
          clock,
        });
        try {
          const badJoin = nodeE.joinFromAdmissionBundle({ nodeKeys: keysD, bundle: tamperedBundle });
          expect(badJoin.ok).toBe(false);
        } finally {
          await nodeE.dispose();
          dbE.close();
        }
      } finally {
        await nodeA2.dispose();
        await nodeB2.dispose();
      }
    } finally {
      await nodeD.dispose();
      dbA.close();
      dbB.close();
      dbD.close();
    }
  });

  test('PinnedTlsWebSocket Ping->Pong handler enforces MAX_PEER_WRITE_BUFFER_BYTES and closes on backpressure overflow', async () => {
    const { key, cert } = generateLoopbackSelfSignedCert();
    const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

    const serverHolder: { sock: tls.TLSSocket | null } = { sock: null };
    const tlsServer = tls.createServer({ key, cert }, (sock) => {
      serverHolder.sock = sock;
      let upgraded = false;
      let reqBuf = '';
      sock.on('data', (chunk) => {
        if (upgraded) return;
        reqBuf += chunk.toString('latin1');
        if (!reqBuf.includes('\r\n\r\n')) return;
        upgraded = true;
        const keyMatch = /Sec-WebSocket-Key:\s*([^\r\n]+)/i.exec(reqBuf);
        const accept = createHash('sha1').update(`${keyMatch?.[1]?.trim() ?? ''}${WS_GUID}`).digest('base64');
        sock.write(
          'HTTP/1.1 101 Switching Protocols\r\n'
          + 'Upgrade: websocket\r\n'
          + 'Connection: Upgrade\r\n'
          + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
        );
        // Pause server reads so client outbound TCP buffer fills when replying with Pongs
        sock.pause();
      });
    });

    await new Promise<void>((resolve) => tlsServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = tlsServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const ws = new PinnedTlsWebSocket(new URL(`wss://127.0.0.1:${port}/mesh`), {
        tls: { ca: cert, serverName: 'localhost' },
      });
      await new Promise<void>((resolve, reject) => {
        ws.addEventListener('open', () => resolve());
        ws.addEventListener('error', () => reject(new Error('PinnedTlsWebSocket failed to open')));
      });

      const closedPromise = new Promise<void>((resolve) => {
        ws.addEventListener('close', () => resolve());
      });

      // Flood 125-byte Ping frames in batches until PinnedTlsWebSocket hits MAX_PEER_WRITE_BUFFER_BYTES and closes
      const pingFrame = makeUnmaskedServerWsFrame(0x9, Buffer.alloc(125, 0x41), true);
      const batch = Buffer.concat(Array.from({ length: 512 }, () => pingFrame));
      let closed = false;
      void closedPromise.then(() => {
        closed = true;
      });
      // How much the system takes in before that differs from one to the next.
      while (!closed) {
        const sock = serverHolder.sock;
        if (!sock || sock.destroyed) break;
        if (!sock.write(batch)) await Promise.race([new Promise<void>((resolve) => sock.once('drain', () => resolve())), closedPromise]);
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      await closedPromise;
      expect(ws.readyState).toBe(3);
      expect(ws.bufferedAmount).toBeLessThanOrEqual(MAX_PEER_WRITE_BUFFER_BYTES + 4096);
    } finally {
      serverHolder.sock?.destroy();
      tlsServer.close();
    }
  });

  test('WsMeshTransport enforces outbound mesh.challenge rate cap and pre-auth timeout once outbound peer becomes authenticatable', async () => {
    // Part A: Exceeding MAX_PRE_AUTH_CHALLENGES_PER_OUTBOUND_CONN evicts unauthenticated outbound socket
    {
      const fake = createFakeWsLikeSocket();
      let nowMs = 1_000_000;
      const transport = new WsMeshTransport(() => fake.ws, undefined, {
        preAuthTimeoutMs: 5_000,
        nowFn: () => nowMs,
      });
      let canAuth = false;
      transport.setOutboundAuthenticator(() => ({ authenticated: false, consumed: true }));
      transport.setCanAuthenticateOutboundPeer(() => canAuth);

      let forwardedChallenges = 0;
      transport.onMessage((_peerId, raw) => {
        if (raw.includes('mesh.challenge')) forwardedChallenges += 1;
      });

      await transport.connectPeer({ peerId: 'node-b', url: 'ws://127.0.0.1:19999/mesh' });
      expect(transport.outboundConnectionCount()).toBe(1);

      canAuth = true;
      for (let i = 1; i <= MAX_PRE_AUTH_CHALLENGES_PER_OUTBOUND_CONN + 2; i += 1) {
        fake.emitMessage(JSON.stringify({ kind: 'mesh.challenge', challenge: `challenge-${i}-12345678` }));
      }
      expect(forwardedChallenges).toBe(MAX_PRE_AUTH_CHALLENGES_PER_OUTBOUND_CONN);
      expect(fake.isClosed()).toBe(true);
      expect(transport.outboundConnectionCount()).toBe(0);
      transport.close();
    }

    // Part B: Pre-group outbound socket arms preAuthTimeoutMs once canAuthenticateOutboundPeer flips true
    {
      const fake = createFakeWsLikeSocket();
      let nowMs = 2_000_000;
      const transport = new WsMeshTransport(() => fake.ws, undefined, {
        preAuthTimeoutMs: 5_000,
        nowFn: () => nowMs,
      });
      let canAuth = false;
      transport.setOutboundAuthenticator(() => ({ authenticated: false, consumed: true }));
      transport.setCanAuthenticateOutboundPeer(() => canAuth);

      await transport.connectPeer({ peerId: 'node-b', url: 'ws://127.0.0.1:19999/mesh' });
      // Before joining a group, socket is not prematurely evicted
      nowMs += 30_000;
      expect(transport.pruneStaleUnauthenticatedSockets(nowMs)).toBe(0);
      expect(transport.outboundConnectionCount()).toBe(1);

      // Node joins group -> canAuth becomes true -> rechallenge arms deadline
      canAuth = true;
      transport.rechallengeUnauthenticatedPeers();
      expect(transport.pruneStaleUnauthenticatedSockets(nowMs + 4_999)).toBe(0);
      expect(transport.outboundConnectionCount()).toBe(1);

      // Past preAuthTimeoutMs -> evicted fail-closed
      nowMs += 5_000;
      expect(transport.pruneStaleUnauthenticatedSockets(nowMs)).toBe(1);
      expect(fake.isClosed()).toBe(true);
      expect(transport.outboundConnectionCount()).toBe(0);
      transport.close();
    }
  });

  test('forgetMember and non-rotating admitMember refresh ElectionNode peer versions immediately without waiting for peerTimeoutMs', async () => {
    const dbA = new Database(':memory:');
    const dbB = new Database(':memory:');
    const mesh = new MemoryClusterMesh();
    const clock = new FakeClusterClock(1_770_000_000_000);
    const nodeA = new ClusterGroupRuntime({
      db: dbA,
      nodeId: 'node-a',
      label: 'A',
      version: '4.0.0',
      secretStore: createEphemeralClusterSecretStore(),
      clock,
      transport: mesh.attach('node-a'),
    });
    const nodeB = new ClusterGroupRuntime({
      db: dbB,
      nodeId: 'node-b',
      label: 'B',
      version: '4.1.0',
      secretStore: createEphemeralClusterSecretStore(),
      clock,
      transport: mesh.attach('node-b'),
    });

    try {
      const created = await nodeA.createGroup({ name: 'Election Refresh Cluster' });
      const keysB = generateNodeKeyBundle();
      const admitB = await nodeA.admitMember({
        candidateNodeId: 'node-b',
        candidateLabel: 'B',
        candidateVersion: '4.1.0',
        candidatePublicKeys: {
          identityPublicPem: keysB.identityPublicPem,
          agreementPublicPem: keysB.agreementPublicPem,
        },
        joinKey: created.joinKey,
      });
      expect(admitB.ok).toBe(true);
      if (!admitB.ok) throw new Error(admitB.reason);
      expect(nodeB.joinFromAdmissionBundle({ nodeKeys: keysB, bundle: admitB.bundle }).ok).toBe(true);

      // Inject an election announce from node-b claiming holding on payments surface so node-a records node-b as holder
      const paymentsSurface = surfaceIdFor(clusterRoleSurface('payments'));
      nodeB.sendEnvelope('election', {
        type: 'announce',
        nodeId: 'node-b',
        version: '4.1.0',
        surfaceId: paymentsSurface,
        holdings: 1,
        state: 'holding',
        fencingToken: 1,
      });
      expect(nodeA.getStatus().roles.payments.holder).toBe('node-b');

      // Evict node-b on node-a: node-a MUST immediately purge node-b from ElectionNode without advancing clock
      const forgotten = nodeA.forgetMember('node-b');
      expect(forgotten.ok).toBe(true);
      expect(nodeA.getStatus().roles.payments.holder).not.toBe('node-b');
    } finally {
      await nodeA.dispose();
      await nodeB.dispose();
      dbA.close();
      dbB.close();
    }
  });

  test('compact-epoch reconnect does NOT trigger O(N^2) authority delta catch-up fan-out', async () => {
    const dbA = new Database(':memory:');
    const dbB = new Database(':memory:');
    const clock = new FakeClusterClock(1_770_000_000_000);
    const sentFramesFromB: Array<{ readonly peerId: string; readonly raw: string }> = [];
    const spyTransportB: ClusterTransport = {
      send(peerId, raw): void {
        sentFramesFromB.push({ peerId, raw });
      },
      onMessage(): () => void {
        return () => {};
      },
      close(): void {},
    };

    const storeA = createEphemeralClusterSecretStore();
    const nodeA = new ClusterGroupRuntime({
      db: dbA,
      nodeId: 'node-a',
      label: 'A',
      version: '4.0.0',
      secretStore: storeA,
      clock,
    });
    const nodeB = new ClusterGroupRuntime({
      db: dbB,
      nodeId: 'node-b',
      label: 'B',
      version: '4.0.0',
      secretStore: createEphemeralClusterSecretStore(),
      clock,
      transport: spyTransportB,
    });

    try {
      const created = await nodeA.createGroup({ name: 'Compact Epoch Cluster' });
      const keysB = generateNodeKeyBundle();
      const keysC = generateNodeKeyBundle();
      const keysD = generateNodeKeyBundle();

      const admitB = await nodeA.admitMember({
        candidateNodeId: 'node-b',
        candidateLabel: 'B',
        candidateVersion: '4.0.0',
        candidatePublicKeys: { identityPublicPem: keysB.identityPublicPem, agreementPublicPem: keysB.agreementPublicPem },
        joinKey: created.joinKey,
      });
      expect(admitB.ok).toBe(true);
      if (!admitB.ok) throw new Error(admitB.reason);
      expect(nodeB.joinFromAdmissionBundle({ nodeKeys: keysB, bundle: admitB.bundle }).ok).toBe(true);

      for (const [id, keys] of [
        ['node-c', keysC],
        ['node-d', keysD],
      ] as const) {
        const res = await nodeA.admitMember({
          candidateNodeId: id,
          candidateLabel: id.toUpperCase(),
          candidateVersion: '4.0.0',
          candidatePublicKeys: { identityPublicPem: keys.identityPublicPem, agreementPublicPem: keys.agreementPublicPem },
          joinKey: created.joinKey,
        });
        expect(res.ok).toBe(true);
      }

      // Build a compact-epoch gen=2 delta (recipientAudienceDigest set, recipientNodeIds omitted) targeted at node-b
      const docA = nodeA.getAuthorityDocument()!;
      const activeMembers = nodeA
        .listMembers()
        .filter((m) => !m.revoked)
        .map((m) => ({ nodeId: m.nodeId, agreementPublicPem: m.agreementPublicPem }));
      const key2 = generateSymmetricGroupKey();
      const compactDoc = issueAuthorityEntry(docA, {
        kind: 'key-epoch',
        id: '2',
        origin: 'node-a',
        state: {
          gen: 2,
          createdAt: clock.now(),
          keyCommitment: keyCommitment(created.groupId, 2, key2),
          recipientAudienceDigest: computeActiveAudienceDigest(activeMembers),
          knownRevokedMembersDigest: computeRevokedMembersDigest([]),
        },
      });
      const matA = JSON.parse(storeA.get(CLUSTER_GROUP_MATERIAL_SECRET_KEY)!) as {
        nodeKeys: { identityPrivatePem: string };
        joinVerifier: string;
      };
      const targetedDelta = buildSignedAuthorityDelta({
        groupId: created.groupId,
        senderNodeId: 'node-a',
        senderIdentityPrivatePem: matA.nodeKeys.identityPrivatePem,
        entries: Object.values(compactDoc.entries),
        currentKeyEpoch: { gen: 2, keyBase64Url: key2, joinVerifier: matA.joinVerifier },
        activeMembers: [{ nodeId: 'node-b', agreementPublicPem: keysB.agreementPublicPem }],
        issuedAt: clock.now(),
      });

      sentFramesFromB.length = 0;
      const applied = nodeB.applySignedAuthorityDelta(targetedDelta);
      expect(applied.ok).toBe(true);
      expect(nodeB.getStatus().keyGeneration).toBe(2);

      // Zero catch-up authority.signed deltas should have been fanned out to node-c or node-d!
      const catchUpFrames = sentFramesFromB.filter(
        (f) => f.raw.includes('"authority.signed"') && (f.peerId === 'node-c' || f.peerId === 'node-d'),
      );
      expect(catchUpFrames).toEqual([]);
    } finally {
      await nodeA.dispose();
      await nodeB.dispose();
      dbA.close();
      dbB.close();
    }
  });

  test('ElectionNode.handleMessage releases stale holder in ClusterHoldingsLedger on standby and contesting announces', () => {
    const clock = new FakeClusterClock(1_770_000_000_000);
    const surface1 = surfaceIdFor(clusterRoleSurface('payments'));
    const surface2 = surfaceIdFor(clusterRoleSurface('checkin'));
    const sent: ElectionMessage[] = [];
    const nodeA = new ElectionNode({
      nodeId: 'node-a',
      version: '4.0.0',
      clock,
      send: (msg) => sent.push(msg),
      timing: {
        heartbeatIntervalMs: 1_000,
        contestWindowMs: 1_500,
        peerTimeoutMs: 15_000,
        yieldRebalanceGap: 2,
      },
    });
    nodeA.registerGate(clusterRoleGate('payments'));
    nodeA.registerGate(clusterRoleGate('checkin'));
    nodeA.start();

    try {
      // node-b holds surface1
      nodeA.handleMessage({
        type: 'announce',
        nodeId: 'node-b',
        version: '4.0.0',
        surfaceId: surface1,
        holdings: 1,
        state: 'holding',
        fencingToken: 1,
      });
      expect(nodeA.getHoldingsLedger().holdingsOf('node-b', clock.monotonicNow())).toBe(1);

      // node-b transitions to standby without node-a receiving a yield frame -> ledger MUST immediately drop to 0
      nodeA.handleMessage({
        type: 'announce',
        nodeId: 'node-b',
        version: '4.0.0',
        surfaceId: surface1,
        holdings: 0,
        state: 'standby',
        fencingToken: 0,
      });
      expect(nodeA.getHoldingsLedger().holdingsOf('node-b', clock.monotonicNow())).toBe(0);

      // Same check for contesting announce
      nodeA.handleMessage({
        type: 'announce',
        nodeId: 'node-b',
        version: '4.0.0',
        surfaceId: surface2,
        holdings: 1,
        state: 'holding',
        fencingToken: 1,
      });
      expect(nodeA.getHoldingsLedger().holdingsOf('node-b', clock.monotonicNow())).toBe(1);

      nodeA.handleMessage({
        type: 'announce',
        nodeId: 'node-b',
        version: '4.0.0',
        surfaceId: surface2,
        holdings: 0,
        state: 'contesting',
        fencingToken: 0,
      });
      expect(nodeA.getHoldingsLedger().holdingsOf('node-b', clock.monotonicNow())).toBe(0);
    } finally {
      void nodeA.stop();
    }
  });

  test('classifyConfigPath rejects machine-local sub-paths while permitting non-local sibling segments', () => {
    expect(classifyConfigPath('drivers.codex.binaryPath.linux').replicate).toBe(false);
    expect(classifyConfigPath('browser.keyFile.path').replicate).toBe(false);
    expect(classifyConfigPath('automation.nodeId.override').replicate).toBe(false);
    expect(classifyConfigPath('automation.listenPort.secondary').replicate).toBe(false);
    expect(classifyConfigPath('drivers.codex.binaryPath').replicate).toBe(false);

    // Non-local segments containing substrings like "port" or "key" remain allowed
    expect(classifyConfigPath('drivers.codex.portableMode').replicate).toBe(true);
    expect(classifyConfigPath('automation.reportSchedule').replicate).toBe(true);
  });

  test('ClusterKeyring.allocateSeq fails closed when restored with initialMinSeq >= Number.MAX_SAFE_INTEGER', () => {
    const groupId = generateGroupId();
    const symKey = generateSymmetricGroupKey();

    for (const exhaustedFloor of [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER + 100]) {
      const keyring = new ClusterKeyring(
        [{ gen: 1, keyBase64Url: symKey, createdAt: 1_000 }],
        { initialMinSeq: exhaustedFloor },
      );
      expect(() =>
        keyring.seal({
          groupId,
          senderId: 'node-a',
          kind: 'heartbeat',
          payload: { ok: true },
          nowMs: 1_770_000_000_000,
        }),
      ).toThrow(/Exhausted safe cluster envelope sequence space/);
    }
  });

  test('WsMeshTransport emits onPeerDisconnected on inbound socket close/eviction and suppresses onPeerAuthenticated when authAckRaw send fails', async () => {
    // Part A: Real inbound-only peer disconnect emits onPeerDisconnected
    {
      const server = new WsMeshTransport();
      const listen = server.listen({ host: '127.0.0.1', port: 0, localNodeId: 'node-a' });
      server.setInboundAuthenticator(({ raw }) => {
        if (raw.includes('mesh.auth')) {
          return {
            authenticated: true,
            peerId: 'node-b',
            consumed: true,
            authAckRaw: JSON.stringify({ kind: 'mesh.auth.ok', ok: true }),
          };
        }
        return { authenticated: false, consumed: true };
      });

      const authedPeers: string[] = [];
      const disconnectedPeers: string[] = [];
      server.onPeerAuthenticated((peerId) => authedPeers.push(peerId));
      const disconnectedPromise = new Promise<string>((resolve) => {
        server.onPeerDisconnected((peerId) => {
          disconnectedPeers.push(peerId);
          resolve(peerId);
        });
      });

      const client = new WebSocket(`${listen.url}?peerId=node-b`);
      await new Promise<void>((resolve, reject) => {
        client.addEventListener('open', () => resolve());
        client.addEventListener('error', () => reject(new Error('client ws error')));
      });
      const ackReceived = new Promise<void>((resolve) => {
        client.addEventListener('message', (ev) => {
          if (typeof ev.data === 'string' && ev.data.includes('mesh.auth.ok')) {
            resolve();
          }
        });
      });
      client.send(JSON.stringify({ kind: 'mesh.auth', nodeId: 'node-b' }));
      await ackReceived;
      expect(authedPeers).toEqual(['node-b']);

      client.close();
      const disconnectedId = await disconnectedPromise;
      expect(disconnectedId).toBe('node-b');
      expect(disconnectedPeers).toEqual(['node-b']);
      server.close();
    }

    // Part B: Failed authAckRaw send (exceeding MAX_PEER_WRITE_BUFFER_BYTES) MUST NOT emit onPeerAuthenticated
    {
      const server = new WsMeshTransport();
      const listen = server.listen({ host: '127.0.0.1', port: 0, localNodeId: 'node-a' });
      const oversizedAck = 'x'.repeat(MAX_PEER_WRITE_BUFFER_BYTES + 128);
      server.setInboundAuthenticator(({ raw }) => {
        if (raw.includes('mesh.auth')) {
          return {
            authenticated: true,
            peerId: 'node-c',
            consumed: true,
            authAckRaw: oversizedAck,
          };
        }
        return { authenticated: false, consumed: true };
      });

      const authedPeers: string[] = [];
      server.onPeerAuthenticated((peerId) => authedPeers.push(peerId));

      const client = new WebSocket(`${listen.url}?peerId=node-c`);
      const clientClosed = new Promise<void>((resolve) => {
        client.addEventListener('close', () => resolve());
      });
      await new Promise<void>((resolve, reject) => {
        client.addEventListener('open', () => resolve());
        client.addEventListener('error', () => reject(new Error('client ws error')));
      });
      client.send(JSON.stringify({ kind: 'mesh.auth', nodeId: 'node-c' }));
      await clientClosed;

      expect(authedPeers).toEqual([]);
      expect(server.authenticatedPeerIds()).toEqual([]);
      server.close();
    }
  });

  test('joinFromAdmissionBundle refuses interleaving while createGroup transition is in flight', async () => {
    const dbA = new Database(':memory:');
    const dbB = new Database(':memory:');
    const clock = new FakeClusterClock(1_770_000_000_000);

    let releaseStop!: () => void;
    let stopCalled!: () => void;
    const stopCalledPromise = new Promise<void>((resolve) => {
      stopCalled = resolve;
    });
    const stopBlocker = new Promise<void>((resolve) => {
      releaseStop = resolve;
    });

    const storeA = createEphemeralClusterSecretStore();
    const nodeA = new ClusterGroupRuntime({
      db: dbA,
      nodeId: 'node-a',
      label: 'A',
      version: '4.0.0',
      secretStore: storeA,
      clock,
    });
    const nodeB = new ClusterGroupRuntime({
      db: dbB,
      nodeId: 'node-b',
      label: 'B',
      version: '4.0.0',
      secretStore: createEphemeralClusterSecretStore(),
      clock,
    });

    try {
      // Prepare an admission bundle from nodeB for nodeA
      const groupB = await nodeB.createGroup({ name: 'Group B' });
      const keysA = generateNodeKeyBundle();
      const admitA = await nodeB.admitMember({
        candidateNodeId: 'node-a',
        candidateLabel: 'A',
        candidateVersion: '4.0.0',
        candidatePublicKeys: {
          identityPublicPem: keysA.identityPublicPem,
          agreementPublicPem: keysA.agreementPublicPem,
        },
        joinKey: groupB.joinKey,
      });
      expect(admitA.ok).toBe(true);
      if (!admitA.ok) throw new Error(admitA.reason);

      // Put nodeA into an initial group so its next createGroup() awaits election.stop()
      await nodeA.createGroup({ name: 'Initial Group' });
      const electionRef = (nodeA as unknown as { election: ElectionNode | null }).election!;
      expect(electionRef).not.toBeNull();
      const origStop = electionRef.stop.bind(electionRef);
      electionRef.stop = async () => {
        stopCalled();
        await stopBlocker;
        await origStop();
      };

      const createPromise = nodeA.createGroup({ name: 'Second Group' });
      await stopCalledPromise;

      // While createGroup() is mid-transition, joinFromAdmissionBundle() MUST fail closed
      const joinWhileCreating = nodeA.joinFromAdmissionBundle({
        nodeKeys: keysA,
        bundle: admitA.bundle,
      });
      expect(joinWhileCreating.ok).toBe(false);
      if (!joinWhileCreating.ok) {
        expect(joinWhileCreating.reason).toMatch(/transition is in flight/i);
      }

      releaseStop();
      const createdSecond = await createPromise;
      expect(createdSecond.name).toBe('Second Group');
      expect(nodeA.getStatus().groupName).toBe('Second Group');
    } finally {
      releaseStop?.();
      await nodeA.dispose();
      await nodeB.dispose();
      dbA.close();
      dbB.close();
    }
  });
});
