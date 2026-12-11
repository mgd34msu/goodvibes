import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { TemplateStore } from './index.ts';

describe('mod-templates', () => {
  test('saves templates, extracts variables, and renders bindings safely', () => {
    const db = new Database(':memory:');
    try {
      const store = new TemplateStore(db);
      const saved = store.save({ name: 'pr-review', body: 'Review {{repo}} PR #{{num}} carefully.' });
      expect(saved.variables).toEqual(['repo', 'num']);
      expect(store.render('pr-review', { repo: 'goodvibes', num: '42' })).toBe('Review goodvibes PR #42 carefully.');
      expect(store.delete(saved.id)).toBe(true);
    } finally {
      db.close();
    }
  });
});
