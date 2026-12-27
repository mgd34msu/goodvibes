import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { KnowledgeGraphStore } from './index.ts';

describe('mod-knowledge', () => {
  test('upserts revisioned nodes, links relations, searches, and cascades edge deletion', async () => {
    const db = new Database(':memory:');
    try {
      const store = new KnowledgeGraphStore(db);
      const n1 = store.upsertNode({ space: 'eng', title: 'Event Sink', body: 'Single SQLite WAL log' });
      const n1v2 = store.upsertNode({ space: 'eng', title: 'Event Sink', body: 'Atomic WAL log + outbox' });
      expect(n1v2.id).toBe(n1.id);
      expect(n1v2.revision).toBe(2);
      const n2 = store.upsertNode({ space: 'eng', title: 'WS Hub', body: 'Cursor replay' });
      // As a person types it, as an agent sends it, and as 4.4.0 stored what it got
      const { id } = store.link(n1.id, n2.id, 'Feeds into');
      expect(store.link(n1.id, n2.id, 'feeds_into').id).toBe(id);
      db.query('INSERT INTO mod_knowledge_edges (id, from_id, to_id, relation, created_at) VALUES (?, ?, ?, ?, ?)').run('ke_old', n1.id, n2.id, 'feeds-into', 1);
      expect(store.withConnections([n2])[0]!.links.map(({ relation }) => relation)).toEqual(['feeds_into']);
      expect(store.getNode(n1.id)?.edges.length).toBe(1);
      expect((await store.hybridSearch('outbox', { space: 'eng', mode: 'lexical' }))[0]?.node.id).toBe(n1.id);
      const graph = await store.getGraph({ limit: 10 });
      expect(graph.nodes.length).toBe(2);
      expect(graph.edges.length).toBe(1);

      const n3 = store.upsertNode({ space: 'eng', title: 'Huge Note', body: 'x'.repeat(2000) });
      const packet = await store.buildPacket({ task: '', budgetTokens: 200 });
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

  test('a note never loses its text to another note', async () => {
    const db = new Database(':memory:');
    try {
      const store = new KnowledgeGraphStore(db);
      const titles = ['C++', 'C#', 'Урок 1', 'Глава 1'];
      const ids = titles.map((title) => store.upsertNode({ title, body: `about ${title}` }).id);
      expect(new Set(ids).size).toBe(titles.length);
      // Each title still finds its own note again
      expect(titles.map((title) => store.upsertNode({ title, body: `more about ${title}` }).id)).toEqual(ids);
      expect(ids.map((id) => store.getNode(id)?.node.body)).toEqual(titles.map((title) => `more about ${title}`));

      // Notes with one title become one that holds the whole text of each, however long they are
      const long = (letter: string) => `${letter.repeat(39_000)} end of ${letter}`;
      const trips = ['a', 'b', 'c'].map((slug) =>
        store.upsertNode({ space: 'trips', slug, title: 'Trip', body: slug === 'c' ? 'short' : long(slug) }).id);
      expect(await store.consolidate('trips')).toEqual({ merged: 2 });
      const [body, ...others] = trips.flatMap((id) => store.getNode(id)?.node.body ?? []);
      expect(others).toEqual([]);
      for (const text of [long('a'), long('b'), 'short']) expect(body).toContain(text);

      // Where each note is from is kept too, also when both say the same
      const combined = ['a', 'b'].map((slug) =>
        store.upsertNode({ space: 'same', slug, title: 'Trip', body: 'the plan', sourceUri: `https://example.com/${slug}` }));
      expect(await store.consolidate('same')).toEqual({ merged: 1 });
      const left = combined.map((note) => store.getNode(note.id)?.node).find((note) => note !== undefined)!;
      for (const { sourceUri } of combined) expect(`${left.sourceUri} ${left.body}`).toContain(sourceUri!);
    } finally {
      db.close();
    }
  });
});
