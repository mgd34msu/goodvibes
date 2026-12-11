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
      expect(store.delete(saved.id)).toBe(true);
      expect(store.list().length).toBe(0);
    } finally {
      db.close();
    }
  });
});
