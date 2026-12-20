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

  test('redacts custom getExtraSecrets values and refuses forged/mismatched sessionIds under active exposure', () => {
    const db = new Database(':memory:');
    const customSecret = 'corp_opaque_template_secret_9876543210';
    const exposed = new Set<string>(['sess-exposed']);
    let callerSid: string | undefined;
    try {
      const store = new TemplateStore(db, {
        getExtraSecrets: () => [customSecret],
        exposure: {
          isExposed: (sid) => exposed.has(sid),
          hasAnyExposed: () => exposed.size > 0,
        },
        isKnownSession: (sid) => sid === 'sess-clean' || sid === 'sess-exposed',
        resolveCallerSessionId: () => callerSid,
      });

      // Forged unknown sessionId cannot bypass active exposure
      expect(() =>
        store.save({ name: 'hijack', body: 'injected', sessionId: 'sess-forged-clean' }),
      ).toThrow(/unverified sessionId/i);

      // Verified clean session succeeds and redacts custom vault secrets from name and body
      const saved = store.save({
        name: `deploy-${customSecret}`,
        body: `Use token ${customSecret} carefully`,
        sessionId: 'sess-clean',
      });
      expect(saved.name).not.toContain(customSecret);
      expect(saved.body).not.toContain(customSecret);
      expect(saved.body).toContain('[REDACTED]');

      // Caller-bound sessionId mismatch is refused
      callerSid = 'sess-exposed';
      expect(() =>
        store.delete(saved.id, { sessionId: 'sess-clean' }),
      ).toThrow(/does not match caller session/i);
      expect(() =>
        store.delete(saved.id),
      ).toThrow(/exposed/i);
    } finally {
      db.close();
    }
  });
});
