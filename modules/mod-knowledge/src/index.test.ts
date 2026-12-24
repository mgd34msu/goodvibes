import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { sanitizeHistoryUrl } from './browser-history.ts';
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

  test('a note never loses its text to another note', () => {
    const db = new Database(':memory:');
    try {
      const store = new KnowledgeGraphStore(db);
      const titles = ['C++', 'C#', 'Урок 1', 'Глава 1'];
      const ids = titles.map((title) => store.upsertNode({ title, body: `about ${title}` }).id);
      expect(new Set(ids).size).toBe(titles.length);
      // Each title still finds its own note again
      expect(titles.map((title) => store.upsertNode({ title, body: `more about ${title}` }).id)).toEqual(ids);
      expect(ids.map((id) => store.getNode(id)?.node.body)).toEqual(titles.map((title) => `more about ${title}`));

      // Two notes with one title that don't fit into one note both stay whole; the short one is still combined
      const long = (letter: string) => `${letter.repeat(39_000)} end of ${letter}`;
      const [a, b, c] = ['a', 'b', 'c'].map((slug) =>
        store.upsertNode({ space: 'trips', slug, title: 'Trip', body: slug === 'c' ? 'short' : long(slug) }).id);
      expect(store.consolidate('trips')).toEqual({ merged: 1, tooLong: 1 });
      const bodies = [a, b, c].map((id) => store.getNode(id!)?.node.body ?? '').join('\n');
      for (const text of ['end of a', 'end of b', 'short']) expect(bodies).toContain(text);
    } finally {
      db.close();
    }
  });

  test('sanitizeHistoryUrl scrubs root-relative redirects, fragments, and matrix parameters', () => {
    const cases: Array<[string, string]> = [
      ['https://idp.example.com/login?next=%2Foauth%2Fcallback%3Fcode%3DSECRET_1%26view%3Dhome', 'SECRET_1'],
      ['https://idp.example.com/login?returnTo=%2Fapp%23code%3DSECRET_2', 'SECRET_2'],
      ['https://idp.example.com/login?next=%2Fapp%2Fpage%3Bjsessionid%3DSECRET_3%3Fok%3D1', 'SECRET_3'],
      ['https://idp.example.com/login?next=%2Fapp%3Bjsessionid%3DSECRET_4', 'SECRET_4'],
      ['https://idp.example.com/login?next=app%2Fpage%3Bjsessionid%3DSECRET_5%3Fok%3D1', 'SECRET_5'],
      ['https://idp.example.com/login?next=app%3Bjsessionid%3DSECRET_6', 'SECRET_6'],
      ['https://idp.example.com/login?next=%252Foauth%252Fcallback%253Fcode%253DSECRET_7%2526view%253Dhome', 'SECRET_7'],
      ['https://idp.example.com/login?next=%2Foauth%2Fcallback%3Fcode%3DSECRET_8%26note%3D100%', 'SECRET_8'],
    ];
    for (const [input, secret] of cases) {
      const cleaned = sanitizeHistoryUrl(input);
      expect(cleaned).not.toBeNull();
      expect(cleaned!.url).not.toContain(secret);
    }
    const preserved = sanitizeHistoryUrl('https://idp.example.com/login?next=%2Foauth%2Fcallback%3Fcode%3DSECRET_1%26view%3Dhome');
    expect(preserved!.url).toContain('view%3Dhome');
  });
});
