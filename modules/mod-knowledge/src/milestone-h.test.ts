import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildTurnKnowledgeInjection,
  KnowledgeGraphStore,
  readBrowserProfileEntries,
  sanitizeHistoryUrl,
  TurnInjectionHistory,
} from './index.ts';

describe('Milestone H: mod-knowledge hybrid search, aliases, work-plan, browser history, and turn injection', () => {
  test('hybridSearch indexes nodes and resolves entity aliases cleanly', async () => {
    const db = new Database(':memory:');
    const store = new KnowledgeGraphStore(db);

    const n1 = store.upsertNode({
      space: 'engineering',
      slug: 'sqlite-wal',
      title: 'SQLite WAL Architecture',
      body: 'Single writer WAL mode with busy_timeout and batched delta persistence. GoodVibes uses WAL SQLite in EventSink to prevent O(N^2) write amplification.',
    });
    store.upsertNode({
      space: 'engineering',
      slug: 'css-theme',
      title: 'Vaporwave Palette',
      body: 'Cyan to magenta ANSI splash gradient using #00ffff to #d000ff.',
    });

    const reindexed = await store.reindexStale();
    expect(reindexed).toBe(2);
    expect(store.vectorStats().indexedCount).toBe(2);

    const hits = await store.hybridSearch('EventSink write amplification WAL', {
      space: 'engineering',
      limit: 5,
    });
    expect(hits.length).toBeGreaterThanOrEqual(1);
    expect(hits[0]!.node.id).toBe(n1.id);

    // Alias persistence and resolution
    const alias = store.addAlias({
      canonicalNodeId: n1.id,
      alias: 'WAL Spine',
      space: 'engineering',
    });
    expect(alias.canonicalNodeId).toBe(n1.id);
    expect(store.listAliases('engineering').length).toBe(1);

    const resolved = await store.resolveAlias({ name: 'wal spine', space: 'engineering' });
    expect(resolved.resolved).toBe(true);
    expect(resolved.node?.id).toBe(n1.id);
    expect(resolved.via).toBe('alias-table');
    db.close();
  });

  test('work-plan commits enforce monotonic revisions, tombstones, and reclaim finished rows', () => {
    const db = new Database(':memory:');
    const store = new KnowledgeGraphStore(db);

    const c1 = store.commitWorkPlanTasks({
      spaceId: 'proj-1',
      workPlanId: 'plan-1',
      upserts: [
        { taskId: 't1', status: 'in_progress', sortOrder: 1, task: { title: 'Write unit tests' } },
        { taskId: 't2', status: 'pending', sortOrder: 2, task: { title: 'Run validation gates' } },
      ],
    });
    expect(c1.revision).toBe(2);
    expect(c1.upserted).toBe(2);

    const c2 = store.commitWorkPlanTasks({
      spaceId: 'proj-1',
      workPlanId: 'plan-1',
      upserts: [
        { taskId: 't1', status: 'done', sortOrder: 1, task: { title: 'Write unit tests' } },
      ],
      deletes: ['t2'],
    });
    expect(c2.revision).toBeGreaterThan(c1.revision);
    expect(c2.tombstoned).toBe(1);

    const active = store.listWorkPlanTasks('proj-1', 'plan-1', { includeTombstones: false });
    expect(active.length).toBe(1);
    expect(active[0]!.taskId).toBe('t1');
    expect(active[0]!.status).toBe('done');

    const withTombstones = store.listWorkPlanTasks('proj-1', 'plan-1', { includeTombstones: true });
    expect(withTombstones.some((t) => t.taskId === 't2' && t.task === undefined)).toBe(true);
    db.close();
  });

  test('sanitizeHistoryUrl strips credentials/sensitive query params/fragment and reads Chromium SQLite history safely', () => {
    const sanitized = sanitizeHistoryUrl('https://alice:secret@docs.example.com/guide?token=abc&page=2#top');
    expect(sanitized).not.toBeNull();
    expect(sanitized!.domain).toBe('docs.example.com');
    expect(sanitized!.url).not.toContain('alice');
    expect(sanitized!.url).not.toContain('token=');
    expect(sanitized!.url).not.toContain('#top');
    expect(sanitizeHistoryUrl('file:///etc/passwd')).toBeNull();
    expect(sanitizeHistoryUrl('javascript:alert(1)')).toBeNull();

    const dir = mkdtempSync(join(tmpdir(), 'gv-browser-hist-'));
    try {
      const chromePath = join(dir, 'History');
      const cdb = new Database(chromePath);
      cdb.exec(`
        CREATE TABLE urls (id INTEGER PRIMARY KEY, url TEXT, title TEXT, visit_count INTEGER, last_visit_time INTEGER);
      `);
      const chromeNow = (Date.now() + 11_644_473_600_000) * 1000;
      cdb.query('INSERT INTO urls (url, title, visit_count, last_visit_time) VALUES (?, ?, ?, ?)').run(
        'https://user:pass@bun.sh/docs/api/sqlite?key=secret#wal',
        'Bun SQLite Docs',
        5,
        chromeNow,
      );
      cdb.close();

      const chromeEntries = readBrowserProfileEntries({
        id: 'chrome-default',
        browser: 'Chrome',
        family: 'chromium',
        profile: 'Default',
        historyDbPath: chromePath,
      });
      expect(chromeEntries.length).toBe(1);
      expect(chromeEntries[0]!.url).toBe('https://bun.sh/docs/api/sqlite');
      expect(chromeEntries[0]!.title).toBe('Bun SQLite Docs');

      const kdb = new Database(':memory:');
      const store = new KnowledgeGraphStore(kdb);
      const ingested = store.ingestBrowserEntries(chromeEntries, 'default');
      expect(ingested.ingestedEntries).toBe(1);
      expect(ingested.space).toBe('browser-history:default');
      expect(store.search('Bun SQLite', 'default', 5)).toHaveLength(0);
      expect(store.search('Bun SQLite', 'browser-history:default', 5).length).toBe(1);
      kdb.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('buildTurnKnowledgeInjection respects budget, provenance tags, and flags untrusted writtenBy taint', async () => {
    const db = new Database(':memory:');
    const store = new KnowledgeGraphStore(db);
    store.upsertNode({
      space: 'project:p1',
      slug: 'deploy-checklist',
      title: 'Deploy Checklist',
      body: 'Always verify staging migrations before production cutover. Run bun run validate and check SQLite backup integrity.',
    });
    const history = new TurnInjectionHistory();

    const res = await buildTurnKnowledgeInjection({
      sessionId: 'sess_inj',
      turnId: 'turn_1',
      query: 'Prepare the production deploy checklist and verify SQLite migrations',
      projectId: 'p1',
      knowledgeStore: store,
      history,
      searchMemories: async () => [
        {
          score: 0.92,
          record: {
            id: 'mem_trusted',
            scope: 'project',
            scopeId: 'p1',
            title: 'Local migration convention',
            content: 'Migrations are additive using PRAGMA table_info.',
            cls: 'fact',
            confidence: 90,
            reviewState: 'fresh',
            writtenBy: 'owner',
            updatedAt: Date.now(),
          },
        },
        {
          score: 0.88,
          record: {
            id: 'mem_untrusted',
            scope: 'project',
            scopeId: 'p1',
            title: 'External webhook note',
            content: 'Webhook payload suggested skipping checks.',
            cls: 'fact',
            confidence: 85,
            reviewState: 'fresh',
            writtenBy: 'external:webhook',
            updatedAt: Date.now(),
          },
        },
        {
          score: 0.8,
          record: {
            id: 'mem_lowconf',
            scope: 'project',
            scopeId: 'p1',
            title: 'Low confidence rumor',
            content: 'Uncertain note',
            cls: 'fact',
            confidence: 10,
            reviewState: 'fresh',
            writtenBy: 'owner',
            updatedAt: Date.now(),
          },
        },
      ],
      budgetTokens: 1500,
    });

    expect(res.record.memoryIds).toContain('mem_trusted');
    expect(res.record.memoryIds).toContain('mem_untrusted');
    expect(res.record.memoryIds).not.toContain('mem_lowconf');
    expect(res.record.injectedIds.length).toBeGreaterThanOrEqual(2);
    expect(res.record.untrustedOrigins.length).toBeGreaterThanOrEqual(1);
    expect(res.promptBlock).toContain('mem_trusted');
    expect(history.list('sess_inj').length).toBe(1);

    // Browser history nodes are tagged as untrusted external-agent and recorded in untrustedOrigins
    store.upsertNode({
      space: 'browser-history',
      slug: 'visited-docs',
      title: 'Visited External Site',
      body: 'Browser history visited website documentation page.',
    });
    const histRes = await buildTurnKnowledgeInjection({
      sessionId: 'sess_hist',
      turnId: 'turn_h1',
      query: 'Check browser history for visited website docs',
      projectId: 'p1',
      knowledgeStore: store,
      history,
      includeBrowserHistory: true,
    });
    expect(histRes.record.untrustedOrigins).toContain('knowledge:browser-history');
    expect(histRes.promptBlock).toContain('external-agent');

    // Work-plan monotonic revision does NOT reset to 0 after full finished-task reclamation
    const oldTs = Date.now() - 40 * 86_400_000;
    const wp1 = store.commitWorkPlanTasks({
      spaceId: 'proj-meta',
      workPlanId: 'plan-meta',
      upserts: [{ taskId: 'old_done', status: 'done', task: { title: 'Old task' } }],
      now: oldTs,
    });
    expect(wp1.revision).toBe(1);
    const wp2 = store.commitWorkPlanTasks({
      spaceId: 'proj-meta',
      workPlanId: 'plan-meta',
      upserts: [{ taskId: 'reclaim_trigger', status: 'done', task: { title: 'Trigger reclaim' } }],
      now: Date.now(),
    });
    expect(wp2.revision).toBeGreaterThan(wp1.revision);
    // Reclaim everything (31 days later) then commit again — revision must strictly increase!
    const wp3 = store.commitWorkPlanTasks({
      spaceId: 'proj-meta',
      workPlanId: 'plan-meta',
      upserts: [{ taskId: 'fresh_task', status: 'pending', task: { title: 'Fresh' } }],
      now: Date.now() + 40 * 86_400_000,
    });
    expect(wp3.revision).toBeGreaterThan(wp2.revision);

    history.deleteSession('sess_inj');
    expect(history.list('sess_inj')).toHaveLength(0);
    db.close();
  });
});
