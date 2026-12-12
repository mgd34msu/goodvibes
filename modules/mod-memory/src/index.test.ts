import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { MemoryStore } from './index.ts';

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
    } finally {
      db.close();
    }
  });
});
