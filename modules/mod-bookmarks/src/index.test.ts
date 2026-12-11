import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { BookmarkStore } from './index.ts';

describe('mod-bookmarks', () => {
  test('strips embedded URL credentials, blocks javascript: URLs, and searches bookmarks', () => {
    const db = new Database(':memory:');
    try {
      const store = new BookmarkStore(db);
      expect(() => store.save({ url: 'javascript:alert(1)', title: 'Bad' })).toThrow();
      const bm = store.save({ url: 'https://user:pass@example.com/docs', title: 'Bun SQLite Docs', tags: ['bun'] });
      expect(bm.url).not.toContain('pass');
      expect(store.search('sqlite').length).toBe(1);
      expect(store.delete(bm.id)).toBe(true);
    } finally {
      db.close();
    }
  });
});
