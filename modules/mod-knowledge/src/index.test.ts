import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { KnowledgeGraphStore } from './index.ts';

describe('mod-knowledge', () => {
  test('upserts revisioned nodes, links relations, searches, and cascades edge deletion', () => {
    const db = new Database(':memory:');
    try {
      const store = new KnowledgeGraphStore(db);
      const n1 = store.upsertNode({ space: 'eng', title: 'Event Sink', body: 'Single SQLite WAL log' });
      const n1v2 = store.upsertNode({ space: 'eng', title: 'Event Sink', body: 'Atomic WAL log + outbox' });
      expect(n1v2.id).toBe(n1.id);
      expect(n1v2.revision).toBe(2);
      const n2 = store.upsertNode({ space: 'eng', title: 'WS Hub', body: 'Cursor replay' });
      store.link(n1.id, n2.id, 'feeds');
      expect(store.getNode(n1.id)?.edges.length).toBe(1);
      expect(store.search('outbox', 'eng')[0]?.id).toBe(n1.id);
      const graph = store.getGraph({ limit: 10 });
      expect(graph.nodes.length).toBe(2);
      expect(graph.edges.length).toBe(1);

      const n3 = store.upsertNode({ space: 'eng', title: 'Huge Note', body: 'x'.repeat(2000) });
      const packet = store.buildPacket({ task: '', budgetTokens: 200 });
      expect(packet.totalCandidates).toBe(3);
      expect(packet.truncated).toBe(true);
      expect(packet.droppedCount).toBeGreaterThanOrEqual(1);
      expect(packet.items.every((n) => n.id !== n3.id)).toBe(true);

      expect(store.deleteNode(n1.id)).toBe(true);
      expect(store.getNode(n2.id)?.edges.length).toBe(0);
    } finally {
      db.close();
    }
  });
});
