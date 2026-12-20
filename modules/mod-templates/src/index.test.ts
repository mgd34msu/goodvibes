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

  test('refuses cross-scope and cross-project template overwrite/reassignment by id', () => {
    const db = new Database(':memory:');
    try {
      const store = new TemplateStore(db);
      const projA = store.save({
        name: 'deploy',
        body: 'Deploy project A',
        scope: 'project',
        projectId: 'projectA',
      });
      const globalTpl = store.save({
        name: 'shared',
        body: 'Global template',
        scope: 'global',
      });

      // Cross-project overwrite by id is refused
      expect(() =>
        store.save({
          id: projA.id,
          name: 'deploy',
          body: 'Hijacked by project B',
          scope: 'project',
          projectId: 'projectB',
        }),
      ).toThrow(/cross-scope/i);

      // Promotion from project -> global by id is refused
      expect(() =>
        store.save({
          id: projA.id,
          name: 'deploy',
          body: 'Promoted to global',
          scope: 'global',
        }),
      ).toThrow(/cross-scope/i);

      // Demotion from global -> project by id is refused
      expect(() =>
        store.save({
          id: globalTpl.id,
          name: 'shared',
          body: 'Claimed by project A',
          scope: 'project',
          projectId: 'projectA',
        }),
      ).toThrow(/cross-scope/i);

      // Original contents remain intact and same-scope update still works
      expect(store.render(projA.id, {}, { projectId: 'projectA' })).toBe('Deploy project A');
      expect(store.render(globalTpl.id, {})).toBe('Global template');
      const updated = store.save({
        id: projA.id,
        name: 'deploy-v2',
        body: 'Updated project A',
        scope: 'project',
        projectId: 'projectA',
      });
      expect(updated.id).toBe(projA.id);
      expect(store.render(projA.id, {}, { projectId: 'projectA' })).toBe('Updated project A');
    } finally {
      db.close();
    }
  });
});
