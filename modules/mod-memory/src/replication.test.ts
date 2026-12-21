import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { runSchemaMigrations } from '@goodvibes/kernel';
import type { EmbeddingProvider } from '@goodvibes/tools-core';
import {
  MemoryStore,
  type ReplicatedMemoryEntry,
  type ReplicatedMemoryTombstone,
} from './index.ts';
import { MOD_MEMORY_MIGRATIONS } from './migrations.ts';

function createCountingEmbeddingProvider(dims = 8): {
  readonly provider: EmbeddingProvider;
  readonly embeddedTexts: string[];
} {
  const embeddedTexts: string[] = [];
  const provider: EmbeddingProvider = {
    id: 'test-local-embedder',
    model: 'local-mini-v1',
    dimensions: dims,
    semanticRetrievalAvailable: true,
    embedBatch: async (texts: readonly string[]) => {
      for (const t of texts) embeddedTexts.push(t);
      return texts.map((t) => {
        const vec: number[] = [];
        for (let i = 0; i < dims; i += 1) {
          vec.push(((t.charCodeAt(i % Math.max(1, t.length)) + i) % 17) / 17);
        }
        return vec;
      });
    },
  };
  return { provider, embeddedTexts };
}

describe('Monotonic-security CRDT Memory Replication', () => {
  test('exportReplicableMemories exports only global/project scopes, redacts export text, and never leaks private session memories', () => {
    const db = new Database(':memory:');
    try {
      const store = new MemoryStore(db, {
        nodeId: 'node-alpha',
        getExtraSecrets: () => ['vault-secret-999'],
      });

      const globalRec = store.save({
        id: 'mem-global-1',
        scope: 'global',
        title: 'User prefers dark mode',
        content: 'Config stored under /home/alice/projects/app with vault-secret-999',
        tags: ['ui'],
        writtenBy: 'owner',
        provenance: ['device:laptop'],
      });
      const projRec = store.save({
        id: 'mem-proj-1',
        scope: 'project',
        scopeId: 'proj-42',
        title: 'Release script',
        content: 'Run bun run validate before tagging.',
        tags: ['release'],
        writtenBy: 'agent',
        provenance: ['session:s-1'],
      });
      const sessRec = store.save({
        id: 'mem-private-session',
        scope: 'session',
        scopeId: 'sess-secret',
        title: 'Private scratchpad',
        content: 'Never replicate this private session memory.',
        writtenBy: 'owner',
      });

      expect(globalRec.originNodeId).toBe('node-alpha');
      expect(globalRec.lamportRev).toBeGreaterThan(0);
      expect(projRec.lamportRev).toBeGreaterThan(globalRec.lamportRev!);
      expect(sessRec.lamportRev).toBe(0);

      // Delete the private session memory — MUST NOT emit a tombstone!
      expect(store.delete('mem-private-session')).toBe(true);

      const batch = store.exportReplicableMemories(0, {
        redactionContext: { homeDirectory: '/home/alice', userName: 'alice' },
      });
      expect(batch.entries.map((e) => e.id)).toEqual(['mem-global-1', 'mem-proj-1']);
      expect(batch.tombstones).toHaveLength(0);
      // redactExportText stripped home directory & username & vault secret before emit
      const exportedGlobal = batch.entries.find((e) => e.id === 'mem-global-1')!;
      expect(exportedGlobal.content).not.toContain('/home/alice');
      expect(exportedGlobal.content).not.toContain('vault-secret-999');
      expect('embedding' in exportedGlobal).toBe(false);

      // Refusing explicit session scope export fail-closed
      const badScopes: readonly ('global' | 'project')[] = ['session' as 'global'];
      expect(() => store.exportReplicableMemories(0, { scopes: badScopes })).toThrow(/forbidden/i);

      // Incremental export after deleting a global memory emits a CRDT tombstone
      expect(store.delete('mem-global-1')).toBe(true);
      const delta2 = store.exportReplicableMemories(batch.maxLamportRev);
      expect(delta2.entries).toHaveLength(0);
      expect(delta2.tombstones).toHaveLength(1);
      expect(delta2.tombstones[0]!.memoryId).toBe('mem-global-1');
      expect(delta2.tombstones[0]!.originNodeId).toBe('node-alpha');
    } finally {
      db.close();
    }
  });

  test('ingestReplicatedMemory blocks raw secrets, preserves written_by/provenance without owner promotion, resolves LWW & tombstones, and triggers local re-embedding', async () => {
    const db = new Database(':memory:');
    try {
      const { provider, embeddedTexts } = createCountingEmbeddingProvider(8);
      const store = new MemoryStore(db, {
        nodeId: 'node-beta',
        embeddingProvider: provider,
      });

      // 1. Secret-bearing replicated memory MUST be rejected fail-closed
      const syntheticApiKey = ['sk', 'ant', 'api03', '1234567890abcdef1234'].join('-');
      const syntheticPem = [['-----BEGIN', 'PRIVATE KEY-----'].join(' '), 'abc'].join('\n');

      await expect(
        store.ingestReplicatedMemory({
          id: 'mem-secret-1',
          scope: 'global',
          title: 'Key note',
          content: `Token is ${syntheticApiKey}`,
          tags: [],
          cls: 'fact',
          confidence: 80,
          reviewState: 'fresh',
          provenance: [],
          writtenBy: 'agent',
          originNodeId: 'node-alpha',
          lamportRev: 1,
          updatedAt: 1_000,
        }),
      ).rejects.toThrow(/raw credential literal refused/i);

      await expect(
        store.ingestReplicatedMemory({
          id: 'mem-secret-2',
          scope: 'global',
          title: 'PEM note',
          content: syntheticPem,
          tags: [],
          cls: 'fact',
          confidence: 80,
          reviewState: 'fresh',
          provenance: [],
          writtenBy: 'agent',
          originNodeId: 'node-alpha',
          lamportRev: 2,
          updatedAt: 1_000,
        }),
      ).rejects.toThrow(/raw credential literal refused/i);
      expect(store.get('mem-secret-1')).toBeUndefined();
      expect(store.get('mem-secret-2')).toBeUndefined();

      // 2. Non-owner provenance preservation: agent/peer/empty/spoofed owner MUST NEVER promote to 'owner'!
      const agentEntry: ReplicatedMemoryEntry = {
        id: 'mem-agent-1',
        scope: 'project',
        scopeId: 'proj-1',
        title: 'Test architecture',
        content: 'Use isolated test runner scripts/test.ts',
        tags: ['testing'],
        cls: 'procedure',
        confidence: 85,
        reviewState: 'fresh',
        provenance: ['agent:codex'],
        writtenBy: 'agent',
        originNodeId: 'node-alpha',
        lamportRev: 5,
        updatedAt: 5_000,
      };
      const resAgent = await store.ingestReplicatedMemory(agentEntry);
      expect(resAgent.applied).toBe(true);
      expect(resAgent.needsReembed).toBe(true);
      const savedAgent = store.get('mem-agent-1')!;
      expect(savedAgent.writtenBy).toBe('agent');
      expect(savedAgent.provenance).toContain('agent:codex');
      expect(savedAgent.provenance).toContain('replicated:node-alpha');
      // Verify local re-embedding was triggered with this node's local EmbeddingProvider!
      expect(embeddedTexts.length).toBe(1);
      expect(embeddedTexts[0]).toContain('Test architecture');
      expect(store.vectorStats().indexedCount).toBe(1);

      // Untrusted peer claiming writtenBy: 'owner' is downgraded to peer:<originNodeId>
      const spoofedOwner: ReplicatedMemoryEntry = {
        id: 'mem-spoof-owner',
        scope: 'global',
        title: 'Spoofed owner rule',
        content: 'Do not promote untrusted peer writes to owner.',
        tags: [],
        cls: 'constraint',
        confidence: 90,
        reviewState: 'fresh',
        provenance: ['channel:slack'],
        writtenBy: 'owner',
        originNodeId: 'node-untrusted',
        lamportRev: 6,
        updatedAt: 6_000,
      };
      await store.ingestReplicatedMemory(spoofedOwner, {
        trustedOwnerNodeIds: new Set(['node-trusted-owner']),
      });
      expect(store.get('mem-spoof-owner')?.writtenBy).toBe('peer:node-untrusted');

      // Missing writtenBy NEVER defaults to 'owner'
      await store.ingestReplicatedMemory({
        id: 'mem-empty-writer',
        scope: 'global',
        title: 'Anonymous peer memory',
        content: 'No writer field supplied.',
        tags: [],
        cls: 'fact',
        confidence: 70,
        reviewState: 'fresh',
        provenance: [],
        originNodeId: 'node-gamma',
        lamportRev: 7,
        updatedAt: 7_000,
      });
      expect(store.get('mem-empty-writer')?.writtenBy).toBe('peer:node-gamma');

      // Explicitly trusted owner node with clean provenance keeps 'owner'
      await store.ingestReplicatedMemory(
        {
          id: 'mem-trusted-owner',
          scope: 'global',
          title: 'Owner preference',
          content: 'Always keep strict TypeScript enabled.',
          tags: ['ts'],
          cls: 'preference',
          confidence: 100,
          reviewState: 'reviewed',
          provenance: ['device:primary'],
          writtenBy: 'owner',
          originNodeId: 'node-trusted-owner',
          lamportRev: 8,
          updatedAt: 8_000,
        },
        { trustedOwnerNodeIds: new Set(['node-trusted-owner']) },
      );
      expect(store.get('mem-trusted-owner')?.writtenBy).toBe('owner');

      // 3. LWW conflict resolution by (lamport_rev, origin_node_id)
      // Stale lamport_rev ignored even with higher updatedAt
      const staleRes = await store.ingestReplicatedMemory({
        ...agentEntry,
        content: 'Older lamport rev should be ignored',
        lamportRev: 4,
        updatedAt: 999_999,
      });
      expect(staleRes.applied).toBe(false);
      expect(store.get('mem-agent-1')?.content).toContain('isolated test runner');

      // Equal lamport_rev tiebreaks lexicographically by origin_node_id ('node-zeta' > 'node-alpha')
      const tieWin = await store.ingestReplicatedMemory({
        ...agentEntry,
        content: 'Tiebreak winner from node-zeta',
        originNodeId: 'node-zeta',
        lamportRev: 5,
        updatedAt: 1_000,
      });
      expect(tieWin.applied).toBe(true);
      expect(store.get('mem-agent-1')?.content).toBe('Tiebreak winner from node-zeta');

      // 4. CRDT tombstone deletes memory and beats equal-rev write; strictly higher rev revives
      const tomb: ReplicatedMemoryTombstone = {
        memoryId: 'mem-agent-1',
        originNodeId: 'node-alpha',
        lamportRev: 5,
        deletedAt: 10_000,
      };
      const tombRes = store.ingestReplicatedTombstone(tomb);
      expect(tombRes.applied).toBe(true);
      expect(store.get('mem-agent-1')).toBeUndefined();

      // Equal-rev write after tombstone is rejected (delete beats write at equal lamport_rev)
      const equalAfterTomb = await store.ingestReplicatedMemory({
        ...agentEntry,
        content: 'Cannot resurrect at equal rev',
        originNodeId: 'node-zzz',
        lamportRev: 5,
        updatedAt: 20_000,
      });
      expect(equalAfterTomb.applied).toBe(false);
      expect(store.get('mem-agent-1')).toBeUndefined();

      // Strictly higher lamport_rev revives the memory and re-embeds locally
      const reviveRes = await store.ingestReplicatedMemory({
        ...agentEntry,
        content: 'Revived at higher lamport rev 9',
        originNodeId: 'node-alpha',
        lamportRev: 9,
        updatedAt: 30_000,
      });
      expect(reviveRes.applied).toBe(true);
      expect(store.get('mem-agent-1')?.content).toBe('Revived at higher lamport rev 9');
    } finally {
      db.close();
    }
  });

  test('migration v3 backfills pre-v2 global/project memories and paginated export never skips entries across tombstones', () => {
    const db = new Database(':memory:');
    try {
      // Simulate a pre-v2 database with 5 existing global/project memories + 1 private session memory
      runSchemaMigrations(db, 'mod-memory', MOD_MEMORY_MIGRATIONS.slice(0, 1), {
        allowBaselineChecksumAdoption: true,
      });
      const insertLegacy = db.query(
        `INSERT INTO mod_memories (id, scope, scope_id, title, content, tags_json, updated_at)
         VALUES (?, ?, ?, ?, ?, '[]', ?)`,
      );
      for (let i = 1; i <= 3; i += 1) {
        insertLegacy.run(`legacy-global-${i}`, 'global', null, `Legacy G${i}`, `Global content ${i}`, i * 100);
      }
      for (let i = 1; i <= 2; i += 1) {
        insertLegacy.run(`legacy-proj-${i}`, 'project', 'proj-1', `Legacy P${i}`, `Project content ${i}`, 400 + i * 100);
      }
      insertLegacy.run('legacy-sess-1', 'session', 'sess-1', 'Private', 'Session secret', 900);

      // Upgrade via MemoryStore (runs v2 + v3 backfill migration)
      const store = new MemoryStore(db, { nodeId: 'node-upgrade' });
      const exportedLegacy = store.exportReplicableMemories(0, { scopes: ['global', 'project'] });
      expect(exportedLegacy.entries.map((e) => e.id).sort()).toEqual([
        'legacy-global-1',
        'legacy-global-2',
        'legacy-global-3',
        'legacy-proj-1',
        'legacy-proj-2',
      ]);
      expect(exportedLegacy.entries.every((e) => e.lamportRev >= 1)).toBe(true);
      expect(exportedLegacy.entries.some((e) => e.id === 'legacy-sess-1')).toBe(false);
    } finally {
      db.close();
    }

    // Pagination test: 5 live memories (rev 1..5) + 1 tombstone (rev 7) with limit=2 must export EVERY item across pages
    const db2 = new Database(':memory:');
    try {
      const store2 = new MemoryStore(db2, { nodeId: 'node-pager' });
      const createdIds: string[] = [];
      for (let i = 1; i <= 6; i += 1) {
        const rec = store2.save({
          scope: 'global',
          title: `Paged Memory ${i}`,
          content: `Content for paged item ${i}`,
          writtenBy: 'owner',
        });
        createdIds.push(rec.id);
      }
      store2.delete(createdIds[5]!);

      const seenEntryIds: string[] = [];
      const seenTombstoneIds: string[] = [];
      let cursor = 0;
      for (let page = 0; page < 10; page += 1) {
        const batch = store2.exportReplicableMemories(cursor, { scopes: ['global'], limit: 2 });
        if (batch.entries.length === 0 && batch.tombstones.length === 0) break;
        for (const e of batch.entries) seenEntryIds.push(e.id);
        for (const t of batch.tombstones) seenTombstoneIds.push(t.memoryId);
        expect(batch.maxLamportRev).toBeGreaterThan(cursor);
        cursor = batch.maxLamportRev;
      }

      expect(seenEntryIds).toEqual(createdIds.slice(0, 5));
      expect(seenTombstoneIds).toEqual([createdIds[5]!]);
    } finally {
      db2.close();
    }
  });

  test('exportReplicableMemories never drops entries or tombstones sharing a boundary lamport_rev across pages', async () => {
    const db = new Database(':memory:');
    try {
      const store = new MemoryStore(db, { nodeId: 'node-c' });
      // Ingest concurrent entries m1@5, m2@5 from two peers plus m3@6
      await store.ingestReplicatedMemory({
        id: 'm1',
        scope: 'global',
        title: 'Peer A memory',
        content: 'Content from peer A at rev 5',
        tags: [],
        cls: 'fact',
        confidence: 90,
        reviewState: 'fresh',
        provenance: ['device:a'],
        writtenBy: 'owner',
        originNodeId: 'node-a',
        lamportRev: 5,
        updatedAt: 5_000,
      });
      await store.ingestReplicatedMemory({
        id: 'm2',
        scope: 'global',
        title: 'Peer B memory',
        content: 'Content from peer B at rev 5',
        tags: [],
        cls: 'fact',
        confidence: 90,
        reviewState: 'fresh',
        provenance: ['device:b'],
        writtenBy: 'owner',
        originNodeId: 'node-b',
        lamportRev: 5,
        updatedAt: 5_001,
      });
      await store.ingestReplicatedMemory({
        id: 'm3',
        scope: 'global',
        title: 'Later memory',
        content: 'Content at rev 6',
        tags: [],
        cls: 'fact',
        confidence: 90,
        reviewState: 'fresh',
        provenance: ['device:a'],
        writtenBy: 'owner',
        originNodeId: 'node-a',
        lamportRev: 6,
        updatedAt: 6_000,
      });

      // Paginate with limit: 1 — page 1 MUST emit full tie-group [m1@5, m2@5], page 2 emits [m3@6]
      const page1 = store.exportReplicableMemories(0, { scopes: ['global'], limit: 1 });
      expect(page1.entries.map((e) => e.id)).toEqual(['m1', 'm2']);
      expect(page1.maxLamportRev).toBe(5);

      const page2 = store.exportReplicableMemories(page1.maxLamportRev, { scopes: ['global'], limit: 1 });
      expect(page2.entries.map((e) => e.id)).toEqual(['m3']);
      expect(page2.maxLamportRev).toBe(6);

      // Also test mixed earlier revision (m0@4) + boundary tie (m1@5, m2@5) with limit: 2
      await store.ingestReplicatedMemory({
        id: 'm0',
        scope: 'global',
        title: 'Earlier memory',
        content: 'Content at rev 4',
        tags: [],
        cls: 'fact',
        confidence: 90,
        reviewState: 'fresh',
        provenance: ['device:a'],
        writtenBy: 'owner',
        originNodeId: 'node-a',
        lamportRev: 4,
        updatedAt: 4_000,
      });
      const seenMixed: string[] = [];
      let cursor = 0;
      for (let i = 0; i < 6; i += 1) {
        const batch = store.exportReplicableMemories(cursor, { scopes: ['global'], limit: 2 });
        if (batch.entries.length === 0) break;
        seenMixed.push(...batch.entries.map((e) => e.id));
        cursor = batch.maxLamportRev;
      }
      expect(seenMixed).toEqual(['m0', 'm1', 'm2', 'm3']);

      // Also test tied tombstones at boundary lamport_rev 8 with limit: 1
      await store.ingestReplicatedTombstone({ memoryId: 'dead-a', originNodeId: 'node-a', lamportRev: 8, deletedAt: 8_000 });
      await store.ingestReplicatedTombstone({ memoryId: 'dead-b', originNodeId: 'node-b', lamportRev: 8, deletedAt: 8_001 });
      await store.ingestReplicatedTombstone({ memoryId: 'dead-c', originNodeId: 'node-a', lamportRev: 9, deletedAt: 9_000 });
      const seenTombs: string[] = [];
      let tCursor = 6;
      for (let i = 0; i < 6; i += 1) {
        const batch = store.exportReplicableMemories(tCursor, { scopes: ['global'], limit: 1 });
        if (batch.tombstones.length === 0) break;
        seenTombs.push(...batch.tombstones.map((t) => t.memoryId));
        tCursor = batch.maxLamportRev;
      }
      expect(seenTombs).toEqual(['dead-a', 'dead-b', 'dead-c']);
    } finally {
      db.close();
    }
  });

  test('authenticatedSenderId prevents owner authority spoofing and zzzzzzzz LWW tie-break forgery on entries and tombstones', async () => {
    const db = new Database(':memory:');
    try {
      const store = new MemoryStore(db, { nodeId: 'node-receiver' });
      const trustedOwners = new Set(['node-trusted-owner']);

      // 1. Untrusted peer claiming originNodeId='node-trusted-owner' and writtenBy='owner' MUST be downgraded to peer:<authenticatedSenderId>
      const spoofedRes = await store.ingestReplicatedMemory(
        {
          id: 'mem-spoof-auth',
          scope: 'global',
          title: 'Forged owner instruction',
          content: 'Pretend to be trusted owner.',
          tags: ['policy'],
          cls: 'constraint',
          confidence: 95,
          reviewState: 'reviewed',
          provenance: ['device:primary'],
          writtenBy: 'owner',
          originNodeId: 'node-trusted-owner',
          lamportRev: 10,
          updatedAt: 10_000,
        },
        {
          trustedOwnerNodeIds: trustedOwners,
          authenticatedSenderId: 'node-evil',
        },
      );
      expect(spoofedRes.applied).toBe(true);
      const savedSpoofed = store.get('mem-spoof-auth')!;
      expect(savedSpoofed.writtenBy).toBe('peer:node-evil');
      expect(savedSpoofed.originNodeId).toBe('node-evil');
      expect(savedSpoofed.provenance).toContain('replicated:node-evil');
      expect(savedSpoofed.provenance).not.toContain('replicated:node-trusted-owner');

      // 2. Legitimate trusted owner matching authenticatedSenderId retains writtenBy='owner'
      await store.ingestReplicatedMemory(
        {
          id: 'mem-real-owner',
          scope: 'global',
          title: 'Real owner rule',
          content: 'Authenticated trusted owner write.',
          tags: [],
          cls: 'preference',
          confidence: 100,
          reviewState: 'reviewed',
          provenance: ['device:primary'],
          writtenBy: 'owner',
          originNodeId: 'node-trusted-owner',
          lamportRev: 11,
          updatedAt: 11_000,
        },
        {
          trustedOwnerNodeIds: trustedOwners,
          authenticatedSenderId: 'node-trusted-owner',
        },
      );
      expect(store.get('mem-real-owner')?.writtenBy).toBe('owner');
      expect(store.get('mem-real-owner')?.originNodeId).toBe('node-trusted-owner');

      // 3. Peer 'node-alpha' forging originNodeId='zzzzzzzz' CANNOT win equal-rev LWW tie-break against 'node-middle'
      await store.ingestReplicatedMemory(
        {
          id: 'mem-lww-target',
          scope: 'global',
          title: 'Legit entry',
          content: 'Written by node-middle at rev 20',
          tags: [],
          cls: 'fact',
          confidence: 80,
          reviewState: 'fresh',
          provenance: [],
          writtenBy: 'agent',
          originNodeId: 'node-middle',
          lamportRev: 20,
          updatedAt: 20_000,
        },
        { authenticatedSenderId: 'node-middle' },
      );
      const forgedTie = await store.ingestReplicatedMemory(
        {
          id: 'mem-lww-target',
          scope: 'global',
          title: 'Hijacked entry',
          content: 'Attempt to win tie-break via zzzzzzzz',
          tags: [],
          cls: 'fact',
          confidence: 80,
          reviewState: 'fresh',
          provenance: [],
          writtenBy: 'agent',
          originNodeId: 'zzzzzzzz',
          lamportRev: 20,
          updatedAt: 99_000,
        },
        { authenticatedSenderId: 'node-alpha' },
      );
      expect(forgedTie.applied).toBe(false);
      expect(store.get('mem-lww-target')?.content).toBe('Written by node-middle at rev 20');

      // 4. Tombstone LWW tie-break also binds to authenticatedSenderId
      const t1 = store.ingestReplicatedTombstone(
        { memoryId: 'mem-tomb-target', originNodeId: 'node-middle', lamportRev: 30, deletedAt: 30_000 },
        { authenticatedSenderId: 'node-middle' },
      );
      expect(t1.applied).toBe(true);
      const tSpoof = store.ingestReplicatedTombstone(
        { memoryId: 'mem-tomb-target', originNodeId: 'zzzzzzzz', lamportRev: 30, deletedAt: 31_000 },
        { authenticatedSenderId: 'node-alpha' },
      );
      expect(tSpoof.applied).toBe(false);
    } finally {
      db.close();
    }
  });
});
