import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import type { EmbeddingProvider } from '@goodvibes/tools-core';
import type { JudgmentPort, JudgmentResult, Questions } from '@goodvibes/judgment';
import { MemoryStore, MemoryUsageTracker } from './index.ts';

describe('mod-memory', () => {
  test('saves, redacts secrets, searches by keywords, and deletes memories', () => {
    const db = new Database(':memory:');
    try {
      const store = new MemoryStore(db);
      const fakeKey = ['sk', 'ant', 'api03', '1234567890abcdefghij1234567890'].join('-');
      const saved = store.save({
        scope: 'project',
        scopeId: 'repo-1',
        title: 'Build command',
        content: `Use bun run typecheck; never commit ${fakeKey}`,
        tags: ['build', 'ci'],
      });
      expect(saved.content).toContain('[REDACTED_API_KEY]');
      expect(saved.content).not.toContain(fakeKey);
      expect(store.search('typecheck').length).toBe(1);
      expect(store.get(saved.id)?.title).toBe('Build command');
      expect(store.delete(saved.id)).toBe(true);
      expect(store.list().length).toBe(0);
    } finally {
      db.close();
    }
  });

  test('consolidates duplicate memories into receipts and applies merge proposals', () => {
    const db = new Database(':memory:');
    try {
      const store = new MemoryStore(db);
      const first = store.save({ scope: 'global', title: 'Editor Style', content: 'Prefer 2 spaces', tags: ['fmt'] });
      const dup = store.save({ scope: 'global', title: 'editor style', content: 'Prefer 2 spaces + single quotes', tags: ['style'] });
      const run = store.consolidate();
      expect(run.receipt.scanned).toBe(2);
      expect(run.proposals.length).toBe(1);
      expect([run.proposals[0]!.primaryId, run.proposals[0]!.secondaryId]).toContain(first.id);
      expect([run.proposals[0]!.primaryId, run.proposals[0]!.secondaryId]).toContain(dup.id);

      // Re-running consolidation before resolving does not duplicate pending proposals
      const secondRun = store.consolidate();
      expect(secondRun.proposals.length).toBe(0);

      const listed = store.listConsolidationReceipts();
      expect(listed.receipts.length).toBe(2);
      expect(listed.pendingProposals.length).toBe(1);
      expect(listed.pendingProposals[0]!.status).toBe('pending');

      const decided = store.decideProposal(run.proposals[0]!.id, 'merge');
      expect(decided.ok).toBe(true);
      expect(decided.status).toBe('merged');
      // Repeated decision on an already-decided proposal is rejected
      expect(() => store.decideProposal(run.proposals[0]!.id, 'delete')).toThrow(/already merged/i);
      expect(store.list().length).toBe(1);
      expect(store.list()[0]!.content).toContain('single quotes');

      // Two memories that don't fit into one are both kept whole, and the proposal stays open
      const long = ['a', 'b'].map((c) => store.save({ title: 'Server notes', content: `${c.repeat(20_000)} end of ${c}` }).content);
      const proposal = store.consolidate().proposals.find((p) => p.secondaryId !== undefined)!;
      expect(() => store.decideProposal(proposal.id, 'merge')).toThrow(/too long to merge/i);
      expect(store.list().map((m) => m.content)).toEqual(expect.arrayContaining(long));
      expect(store.decideProposal(proposal.id, 'keep').status).toBe('kept');

      // Two titles for one text are both kept
      for (const title of ['Garage door code', 'Alarm of the garage']) store.save({ title, content: 'It is on the note in the drawer' });
      const twoTitles = store.consolidate().proposals.find((p) => p.secondaryId !== undefined)!;
      expect(store.decideProposal(twoTitles.id, 'merge').status).toBe('merged');
      const merged = store.get(twoTitles.primaryId)!;
      for (const text of ['Garage door code', 'Alarm of the garage', 'in the drawer']) expect(`${merged.title}\n${merged.content}`).toContain(text);
    } finally {
      db.close();
    }
  });

  test('preserves provider.dimensions (768-dim) without truncating to 384 and handles injected memory id === "none" in MemoryUsageTracker without RangeError', async () => {
    const db = new Database(':memory:');
    try {
      // M-14: 768-dim provider stores full 768-float embeddings (3072 bytes) and reports dims: 768
      const dims = 768;
      const provider768: EmbeddingProvider = {
        id: 'test-http',
        model: 'nomic-embed-text',
        dimensions: dims,
        semanticRetrievalAvailable: true,
        embedBatch: async (texts) => texts.map((t) => {
          const v = Array.from({ length: dims }, () => 0);
          // Place distinguishing signal strictly in upper dimensions (> 384) so truncation would break cosine similarity
          if (t.includes('alpha-upper')) v[700] = 1;
          else v[701] = 1;
          return v;
        }),
      };
      const store = new MemoryStore(db, { embeddingProvider: provider768 });
      expect(store.vectorStats().dims).toBe(768);
      const mA = store.save({ scope: 'global', title: 'Doc A', content: 'alpha-upper details' });
      const mB = store.save({ scope: 'global', title: 'Doc B', content: 'beta-upper details' });
      await store.reindexStale();
      const rowA = db.query<{ embedding: Uint8Array }, [string]>('SELECT embedding FROM mod_memory_vectors WHERE record_id = ?').get(mA.id);
      expect(rowA?.embedding.byteLength).toBe(768 * 4);
      const hits = await store.hybridSearch('alpha-upper', { mode: 'semantic', limit: 2 });
      expect(hits[0]?.record.id).toBe(mA.id);
      expect(mB.id).not.toBe(mA.id);

      // L-15: Memory with caller-chosen id === 'none' does not cause MemoryUsageTracker.onTurnCompleted to throw RangeError
      const noneMem = store.save({ id: 'none', scope: 'global', title: 'Sentinel Memory', content: 'Always use bun run test' });
      expect(noneMem.id).toBe('none');
      const fakePort: JudgmentPort = {
        model: 'test-model',
        ask: async <const Q extends Questions>() => ({
          decisionId: 'dec_test_none' as never,
          answers: {
            rank: {
              type: 'choice',
              choice: 'mem_0',
              confidence: 0.95,
              probabilities: { mem_0: 0.95, none: 0.05 },
            },
          },
          model: 'test-model',
          requestedModel: 'test-model',
          usage: { inputTokens: 10, outputTokens: 5 },
          latencyMs: 1,
          requestId: 'req_test_none',
        }) as unknown as JudgmentResult<Q>,
      };
      const tracker = new MemoryUsageTracker({
        store,
        judgmentPort: () => fakePort,
      });
      tracker.onComposed('turn-none', ['none'], Date.now(), 'sess-none');
      const usage = await tracker.onTurnCompleted('turn-none', 'I ran bun run test as instructed.');
      expect(usage.assessed).toEqual(['none']);
      expect(usage.referenced).toEqual(['none']);
      tracker.dispose();
    } finally {
      db.close();
    }
  });
});
