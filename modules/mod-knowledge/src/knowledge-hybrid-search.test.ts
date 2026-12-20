import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { JudgmentPort, JudgmentResult, Questions } from '@goodvibes/judgment';
import { HASHED_EMBEDDING_PROVIDER, type EmbeddingProvider } from '@goodvibes/tools-core';
import {
  buildTurnKnowledgeInjection,
  createKnowledgeModule,
  discoverBrowserProfiles,
  KnowledgeGraphStore,
  readBrowserProfileEntries,
  sanitizeHistoryUrl,
  TurnInjectionHistory,
  withLockedSqliteCopy,
} from './index.ts';

describe('mod-knowledge hybrid search, aliases, work-plan, browser history, and turn injection', () => {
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

  test('work-plan structured redaction keeps JSON valid, consolidate repoints aliases, and indexNodes survives concurrent delete', async () => {
    const db = new Database(':memory:');
    try {
      db.exec('PRAGMA foreign_keys = ON;');
      let deleteDuringEmbed: (() => void) | undefined;
      const provider: EmbeddingProvider = {
        id: 'test-embed',
        model: 'test-v1',
        dimensions: 4,
        semanticRetrievalAvailable: true,
        embedBatch: async (texts) => {
          deleteDuringEmbed?.();
          deleteDuringEmbed = undefined;
          return texts.map(() => [0.5, 0.5, 0.5, 0.5]);
        },
      };
      const store = new KnowledgeGraphStore(db, { embeddingProvider: provider });

      // 1. Finding #2: credential-named key in work-plan task MUST remain valid JSON when read back
      const secretVal = ['top', 'secret', 'pw', '42'].join('-');
      store.commitWorkPlanTasks({
        spaceId: 'p1',
        workPlanId: 'wp_sec',
        upserts: [
          {
            taskId: 't_cred',
            status: 'pending',
            task: { title: 'Rotate DB', password: secretVal, api_key: secretVal },
          },
        ],
      });
      const listed = store.listWorkPlanTasks('p1', 'wp_sec');
      expect(listed).toHaveLength(1);
      expect(listed[0]!.task?.['password']).toBe('[REDACTED]');
      expect(listed[0]!.task?.['api_key']).toBe('[REDACTED]');
      expect(JSON.stringify(listed[0]!.task)).not.toContain(secretVal);

      // 2. Finding #17: malformed task_json in DB does not crash listWorkPlanTasks
      db.query(
        'UPDATE mod_knowledge_work_plan_tasks SET task_json = ? WHERE task_id = ?',
      ).run('{broken-json', 't_cred');
      expect(() => store.listWorkPlanTasks('p1', 'wp_sec')).not.toThrow();

      // 3. Finding #12: consolidate repoints aliases from merged duplicate node to surviving node
      const n1 = store.upsertNode({ space: 'eng', slug: 'auth-a', title: 'OAuth Architecture', body: 'Part one.' });
      const n2 = store.upsertNode({ space: 'eng', slug: 'auth-b', title: 'OAuth Architecture', body: 'Part two.' });
      // Make n1 deterministically newer than n2 so n1 is the survivor and n2 is merged into n1
      db.query('UPDATE mod_knowledge_nodes SET updated_at = ? WHERE id = ?').run(2_000_000, n1.id);
      db.query('UPDATE mod_knowledge_nodes SET updated_at = ? WHERE id = ?').run(1_000_000, n2.id);
      store.addAlias({ space: 'eng', alias: 'Legacy Auth Alias', canonicalNodeId: n2.id });
      const cons = store.consolidate('eng');
      expect(cons.merged).toBe(1);
      const resolved = await store.resolveAlias({ name: 'Legacy Auth Alias', space: 'eng' });
      expect(resolved.resolved).toBe(true);
      expect(resolved.node?.id).toBe(n1.id);

      // 4. Finding #13: concurrent delete during embedBatch does not throw FK violation
      const doomed = store.upsertNode({ space: 'eng', slug: 'ephemeral', title: 'Ephemeral', body: 'Will vanish.' });
      const keeper = store.upsertNode({ space: 'eng', slug: 'keeper', title: 'Keeper', body: 'Stays alive.' });
      deleteDuringEmbed = () => { store.deleteNode(doomed.id); };
      const indexed = await store.indexNodes([doomed, keeper]);
      expect(indexed).toBe(1);
    } finally {
      db.close();
    }
  });

  test('turn injection invalidates cache on memory edits, enforces half-open validUntil, and searches browser-history:* subspaces', async () => {
    const db = new Database(':memory:');
    try {
      const store = new KnowledgeGraphStore(db);
      store.ingestBrowserEntries([
        {
          url: 'https://sqlite.org/wal.html',
          domain: 'sqlite.org',
          title: 'SQLite WAL Documentation',
          visitCount: 4,
          lastVisitAt: Date.now(),
          source: 'history',
          browser: 'Chrome',
        },
      ], 'work-profile');
      const history = new TurnInjectionHistory();

      // Subspace browser-history:work-profile MUST be queried and marked untrusted
      const subRes = await buildTurnKnowledgeInjection({
        sessionId: 's_sub',
        query: 'Check browser history for sqlite wal documentation',
        knowledgeStore: store,
        history,
        includeBrowserHistory: true,
      });
      expect(subRes.record.untrustedOrigins).toContain('knowledge:browser-history:work-profile');

      // Half-open [validFrom, validUntil): now === validUntil MUST be excluded
      const exactTs = 1_700_000_500_000;
      const boundaryRes = await buildTurnKnowledgeInjection({
        sessionId: 's_bound',
        query: 'Verify temporal window boundary check',
        now: exactTs,
        searchMemories: async () => [
          {
            score: 0.9,
            record: {
              id: 'mem_exp_exact',
              scope: 'global',
              title: 'Expiring memory',
              content: 'Expires at exactTs',
              cls: 'fact',
              confidence: 90,
              reviewState: 'fresh',
              validFrom: exactTs - 10_000,
              validUntil: exactTs,
              updatedAt: exactTs - 1_000,
            },
          },
        ],
      });
      expect(boundaryRes.record.memoryIds).not.toContain('mem_exp_exact');

      // Relevance cache MUST miss when memory title/content changes even if reviewState stays 'fresh'
      let judgeCalls = 0;
      const fakePort: JudgmentPort = {
        model: 'stub',
        ask: async <const Q extends Questions>(req: {
          readonly state: unknown;
          readonly questions: Q;
        }): Promise<JudgmentResult<Q>> => {
          judgeCalls += 1;
          const isScope = Object.prototype.hasOwnProperty.call(req.questions, 'scope');
          if (isScope) {
            return {
              requestedModel: 'stub',
              model: 'stub',
              answers: {
                scope: {
                  type: 'choice',
                  choice: 'global',
                  confidence: 1,
                  probabilities: { workspace: 0, global: 1, both: 0, none: 0 },
                },
              } as unknown as JudgmentResult<Q>['answers'],
              usage: { inputTokens: 1, outputTokens: 1 },
              latencyMs: 1,
              requestId: 'req_scope',
            };
          }
          const isRelevant = JSON.stringify(req.state).includes('UPDATED');
          const scoreVal = isRelevant ? 3 : 0;
          return {
            requestedModel: 'stub',
            model: 'stub',
            answers: {
              relevance: {
                type: 'score',
                score: scoreVal,
                confidence: 1,
                legend: { '0': '0', '1': '1', '2': '2', '3': '3' },
                probabilities: {
                  '0': scoreVal === 0 ? 1 : 0,
                  '1': 0,
                  '2': 0,
                  '3': scoreVal === 3 ? 1 : 0,
                },
              },
            } as unknown as JudgmentResult<Q>['answers'],
            usage: { inputTokens: 1, outputTokens: 1 },
            latencyMs: 1,
            requestId: 'req_rank',
          };
        },
      };

      const r1 = await buildTurnKnowledgeInjection({
        sessionId: 's_cache',
        query: 'Inspect cache invalidation semantics',
        judgmentPort: fakePort,
        history,
        searchMemories: async () => [{
          score: 0.9,
          record: {
            id: 'mem_edit_1',
            scope: 'global',
            title: 'Original title',
            content: 'Original body',
            cls: 'fact',
            confidence: 90,
            reviewState: 'fresh',
            updatedAt: 1000,
          },
        }],
      });
      expect(r1.record.memoryIds).toHaveLength(0);

      const r2 = await buildTurnKnowledgeInjection({
        sessionId: 's_cache',
        query: 'Inspect cache invalidation semantics',
        judgmentPort: fakePort,
        history,
        searchMemories: async () => [{
          score: 0.9,
          record: {
            id: 'mem_edit_1',
            scope: 'global',
            title: 'UPDATED title',
            content: 'UPDATED body',
            cls: 'fact',
            confidence: 90,
            reviewState: 'fresh',
            updatedAt: 2000,
          },
        }],
      });
      expect(r2.record.memoryIds).toContain('mem_edit_1');
      expect(judgeCalls).toBeGreaterThanOrEqual(4);
    } finally {
      db.close();
    }
  });

  test('browser-history enforces copy/read caps, symlink refusal, Firefox moz_bookmarks, Safari Bookmarks.plist, and win32 discovery', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-bh-parity-'));
    try {
      // 1. Bounded copy & symlink protection
      const bigFile = join(dir, 'big.sqlite');
      writeFileSync(bigFile, Buffer.alloc(4096, 65));
      expect(() => withLockedSqliteCopy(bigFile, () => true, 1024)).toThrow(/exceeds maximum allowed size/i);
      const symPath = join(dir, 'sym.sqlite');
      symlinkSync(bigFile, symPath);
      expect(() => withLockedSqliteCopy(symPath, () => true)).toThrow();

      // 2. Firefox moz_bookmarks extraction
      const ffPath = join(dir, 'places.sqlite');
      const ffDb = new Database(ffPath);
      ffDb.exec(`
        CREATE TABLE moz_places (id INTEGER PRIMARY KEY, url TEXT, title TEXT, visit_count INTEGER, last_visit_date INTEGER, hidden INTEGER DEFAULT 0);
        CREATE TABLE moz_bookmarks (id INTEGER PRIMARY KEY, type INTEGER, fk INTEGER, title TEXT, dateAdded INTEGER);
      `);
      const nowMicros = Date.now() * 1000;
      ffDb.query('INSERT INTO moz_places (id, url, title, visit_count, last_visit_date, hidden) VALUES (1, ?, ?, 3, ?, 0)').run(
        'https://mozilla.org/docs?token=stripme',
        'MDN Web Docs',
        nowMicros,
      );
      ffDb.query('INSERT INTO moz_bookmarks (id, type, fk, title, dateAdded) VALUES (10, 1, 1, ?, ?)').run(
        'Saved MDN Bookmark',
        nowMicros,
      );
      ffDb.close();

      const ffEntries = readBrowserProfileEntries({
        id: 'firefox:default',
        browser: 'Firefox',
        family: 'firefox',
        profile: 'default',
        historyDbPath: ffPath,
      });
      expect(ffEntries.some((e) => e.url === 'https://mozilla.org/docs')).toBe(true);
      expect(ffEntries.some((e) => e.title === 'Saved MDN Bookmark')).toBe(true);

      // 3. Safari Bookmarks.plist (XML plist) + bounded file cap
      const safariPlist = join(dir, 'Bookmarks.plist');
      writeFileSync(safariPlist, `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>Children</key>
  <array>
    <dict>
      <key>WebBookmarkType</key><string>WebBookmarkTypeLeaf</string>
      <key>URLString</key><string>https://webkit.org/blog?auth=strip</string>
      <key>URIDictionary</key><dict><key>title</key><string>WebKit Blog</string></dict>
      <key>WebBookmarkDateAdded</key><real>700000000</real>
    </dict>
  </array>
</dict>
</plist>`);
      const safariEntries = readBrowserProfileEntries({
        id: 'safari:default',
        browser: 'Safari',
        family: 'safari',
        profile: 'Default',
        bookmarksPath: safariPlist,
      });
      expect(safariEntries).toHaveLength(1);
      expect(safariEntries[0]!.url).toBe('https://webkit.org/blog');
      expect(safariEntries[0]!.title).toBe('WebKit Blog');
      expect(safariEntries[0]!.source).toBe('bookmark');

      // Oversized bookmarks file skipped cleanly
      expect(readBrowserProfileEntries({
        id: 'safari:default',
        browser: 'Safari',
        family: 'safari',
        profile: 'Default',
        bookmarksPath: safariPlist,
      }, { maxFileBytes: 16 })).toHaveLength(0);

      // 4. Windows (win32) discovery paths
      const winHome = join(dir, 'winhome');
      const chromeDir = join(winHome, 'AppData', 'Local', 'Google', 'Chrome', 'User Data', 'Default');
      const ffWinDir = join(winHome, 'AppData', 'Roaming', 'Mozilla', 'Firefox', 'Profiles', 'abc.default-release');
      mkdirSync(chromeDir, { recursive: true });
      mkdirSync(ffWinDir, { recursive: true });
      writeFileSync(join(chromeDir, 'History'), '');
      writeFileSync(join(ffWinDir, 'places.sqlite'), '');
      const discovered = discoverBrowserProfiles(winHome, 'win32');
      expect(discovered.some((p) => p.browser === 'Chrome' && p.family === 'chromium')).toBe(true);
      expect(discovered.some((p) => p.browser === 'Firefox' && p.family === 'firefox')).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Round-2 audit regressions: L2 normalization + >0.05 floor, concurrent revision race, knowledge.rank abstain & limit > 6, and XML plist __proto__ guard', async () => {
    const db = new Database(':memory:');
    const dir = mkdtempSync(join(tmpdir(), 'gv-kb-r2-'));
    try {
      const makeVec = (x: number, y: number): number[] => {
        const v = new Array<number>(384).fill(0);
        v[0] = x;
        v[1] = y;
        return v;
      };

      // 1. Non-unit embedding vectors normalize identically on write & query; orthogonal excluded under mode: 'semantic'
      const nonUnitProvider: EmbeddingProvider = {
        id: 'kb-nonunit',
        model: 'scale-384',
        dimensions: 384,
        semanticRetrievalAvailable: true,
        async embedBatch(texts) {
          return texts.map((t) => {
            if (t.includes('ALPHA')) return makeVec(5, 0);
            if (t.includes('QUERY_X')) return makeVec(2, 0);
            if (t.includes('ORTHO')) return makeVec(0, 5);
            return makeVec(0, 0);
          });
        },
      };
      const store = new KnowledgeGraphStore(db, { embeddingProvider: nonUnitProvider });
      const nAlpha = store.upsertNode({ space: 'docs', slug: 'alpha', title: 'ALPHA', body: 'Scaled X vector' });
      const nOrtho = store.upsertNode({ space: 'docs', slug: 'ortho', title: 'ORTHO', body: 'Scaled Y vector' });
      await store.indexNodes([nAlpha, nOrtho]);
      const semHits = await store.hybridSearch('QUERY_X', { mode: 'semantic', limit: 10 });
      expect(semHits.map((h) => h.node.id)).toEqual([nAlpha.id]);
      expect(semHits[0]!.vectorSimilarity).toBeGreaterThan(0.99);

      // 2. Concurrent revision race in async indexNodes never overwrites newer revision vector
      let releaseSlow: (() => void) | null = null;
      const slowGate = new Promise<void>((resolve) => { releaseSlow = resolve; });
      const raceProvider: EmbeddingProvider = {
        id: 'kb-race',
        model: 'race-384',
        dimensions: 384,
        semanticRetrievalAvailable: true,
        async embedBatch(texts) {
          if (texts.some((t) => t.includes('REV_ONE'))) {
            await slowGate;
            return texts.map(() => makeVec(1, 0));
          }
          if (texts.some((t) => t.includes('REV_TWO')) || texts.some((t) => t.includes('PROBE_Y'))) {
            return texts.map(() => makeVec(0, 1));
          }
          return texts.map(() => makeVec(1, 0));
        },
      };
      const raceDb = new Database(':memory:');
      try {
        const raceStore = new KnowledgeGraphStore(raceDb, { embeddingProvider: raceProvider });
        const v1 = raceStore.upsertNode({ space: 'docs', slug: 'race', title: 'REV_ONE', body: 'Initial' });
        const slowPromise = raceStore.indexNodes([v1]);
        const v2 = raceStore.upsertNode({ space: 'docs', slug: 'race', title: 'REV_TWO', body: 'Updated' });
        expect(v2.revision).toBe(v1.revision + 1);
        expect(await raceStore.indexNodes([v2])).toBe(1);
        releaseSlow!();
        expect(await slowPromise).toBe(0);
        const yHits = await raceStore.hybridSearch('PROBE_Y', { mode: 'semantic' });
        expect(yHits.map((h) => h.node.id)).toEqual([v2.id]);
        const xHits = await raceStore.hybridSearch('PROBE_X', { mode: 'semantic' });
        expect(xHits).toHaveLength(0);
      } finally {
        raceDb.close();
      }

      // 3. knowledge.rank: abstained scope='none' does NOT short-circuit; acted scope='none' DOES; >6 candidates not dropped
      let scopeConfidence = 0.55; // low confidence => abstains (confirm/escalate, not 'act')
      const rankPort: JudgmentPort = {
        model: 'stub',
        ask: async <const Q extends Questions>(req: { readonly state: unknown; readonly questions: Q }): Promise<JudgmentResult<Q>> => {
          if (Object.prototype.hasOwnProperty.call(req.questions, 'scope')) {
            return {
              requestedModel: 'stub',
              model: 'stub',
              answers: {
                scope: {
                  type: 'choice',
                  choice: 'none',
                  confidence: scopeConfidence,
                  probabilities: {
                    workspace: (1 - scopeConfidence) / 3,
                    global: (1 - scopeConfidence) / 3,
                    both: (1 - scopeConfidence) / 3,
                    none: scopeConfidence,
                  },
                },
              } as unknown as JudgmentResult<Q>['answers'],
              usage: { inputTokens: 1, outputTokens: 1 },
              latencyMs: 1,
              requestId: 'req_scope_r2',
            };
          }
          const candText = (req.state as { readonly candidate?: string }).candidate ?? '';
          const scoreVal = candText === 'cand-9' ? 3 : 1;
          return {
            requestedModel: 'stub',
            model: 'stub',
            answers: {
              relevance: {
                type: 'score',
                score: scoreVal,
                confidence: 0.99,
                legend: { '0': '0', '1': '1', '2': '2', '3': '3' },
                probabilities: {
                  '0': 0,
                  '1': scoreVal === 1 ? 0.99 : 0.01,
                  '2': 0,
                  '3': scoreVal === 3 ? 0.99 : 0,
                },
              },
            } as unknown as JudgmentResult<Q>['answers'],
            usage: { inputTokens: 1, outputTokens: 1 },
            latencyMs: 1,
            requestId: 'req_rank_r2',
          };
        },
      };
      const rpcs = new Map<string, (input: unknown) => Promise<unknown>>();
      const mod = createKnowledgeModule(db, { judgmentPort: () => rankPort });
      mod.setup({
        registerRpc: (def) => { rpcs.set(def.method, def.handler as (input: unknown) => Promise<unknown>); },
        publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      });

      const tenCandidates = Array.from({ length: 10 }, (_, i) => `cand-${i + 1}`);
      const abstainedRes = await rpcs.get('knowledge.rank')!({
        query: 'Find cand-9',
        candidates: tenCandidates,
        limit: 10,
      }) as { scope: string; ranked: Array<{ candidate?: string; relevance: number }> };
      // Abstained scope='none' falls back to 'both' and ranks all 10 candidates (cand-9 ranks first!)
      expect(abstainedRes.scope).toBe('both');
      expect(abstainedRes.ranked).toHaveLength(10);
      expect(abstainedRes.ranked[0]!.candidate).toBe('cand-9');

      // When limit is omitted with 10 candidates, items beyond 8 are appended below scored items (none dropped)
      const defaultLimitRes = await rpcs.get('knowledge.rank')!({
        query: 'Find items',
        candidates: tenCandidates,
      }) as { ranked: Array<{ candidate?: string; relevance: number }> };
      expect(defaultLimitRes.ranked).toHaveLength(10);

      // Acted scope='none' (high confidence) DOES short-circuit to []
      scopeConfidence = 0.99;
      const actedNoneRes = await rpcs.get('knowledge.rank')!({
        query: 'hi',
        candidates: tenCandidates,
        limit: 10,
      }) as { scope: string; ranked: unknown[] };
      expect(actedNoneRes.scope).toBe('none');
      expect(actedNoneRes.ranked).toHaveLength(0);
      mod.dispose?.();

      // 4. XML plist parser ignores __proto__/constructor/prototype keys
      const evilPlist = join(dir, 'EvilBookmarks.plist');
      writeFileSync(evilPlist, `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>__proto__</key><dict><key>gvPolluted</key><string>pwned</string></dict>
  <key>constructor</key><string>bad</string>
  <key>prototype</key><string>bad</string>
  <key>Children</key>
  <array>
    <dict>
      <key>WebBookmarkType</key><string>WebBookmarkTypeLeaf</string>
      <key>URLString</key><string>https://example.org/safe</string>
      <key>URIDictionary</key><dict><key>__proto__</key><string>ignore</string><key>title</key><string>Safe Entry</string></dict>
    </dict>
  </array>
</dict>
</plist>`);
      const parsedEntries = readBrowserProfileEntries({
        id: 'safari:evil',
        browser: 'Safari',
        family: 'safari',
        profile: 'Default',
        bookmarksPath: evilPlist,
      });
      expect(parsedEntries).toHaveLength(1);
      expect(parsedEntries[0]!.title).toBe('Safe Entry');
      expect(({} as Record<string, unknown>)['gvPolluted']).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
      db.close();
    }
  });

  test('Round-4 audit regressions: buildTurnKnowledgeInjection isolation without projectId and read-only knowledge_alias_resolve', async () => {
    const db = new Database(':memory:');
    try {
      const store = new KnowledgeGraphStore(db);
      store.upsertNode({
        space: 'global',
        slug: 'global-deploy-policy',
        title: 'Global Deploy Policy',
        body: 'Global deployment checklist and release policy across all workspaces.',
      });
      store.upsertNode({
        space: 'project:secret-proj',
        slug: 'secret-proj-deploy',
        title: 'Secret Project Deploy',
        body: 'Private deployment checklist for secret-proj only.',
      });
      store.upsertNode({
        space: 'default',
        slug: 'default-deploy',
        title: 'Default Deploy Note',
        body: 'Shared default deployment checklist.',
      });

      const allMemories = [
        {
          score: 0.95,
          record: {
            id: 'mem_global_1',
            scope: 'global' as const,
            title: 'Global deploy preference',
            content: 'Always run deployment checklist before release.',
            cls: 'preference',
            confidence: 90,
            reviewState: 'fresh' as const,
            writtenBy: 'owner',
            updatedAt: Date.now(),
          },
        },
        {
          score: 0.96,
          record: {
            id: 'mem_proj_other',
            scope: 'project' as const,
            scopeId: 'secret-proj',
            title: 'Other project deploy secret',
            content: 'Private secret-proj deployment checklist instructions.',
            cls: 'fact',
            confidence: 95,
            reviewState: 'fresh' as const,
            writtenBy: 'owner',
            updatedAt: Date.now(),
          },
        },
        {
          score: 0.97,
          record: {
            id: 'mem_sess_other',
            scope: 'session' as const,
            scopeId: 'other-sess',
            title: 'Other session deploy note',
            content: 'Ephemeral other-sess deployment checklist details.',
            cls: 'fact',
            confidence: 95,
            reviewState: 'fresh' as const,
            writtenBy: 'owner',
            updatedAt: Date.now(),
          },
        },
        {
          score: 0.91,
          record: {
            id: 'mem_exposed_device',
            scope: 'global' as const,
            title: 'Paired device deploy note',
            content: 'Device submitted deployment checklist reminder.',
            cls: 'fact',
            confidence: 85,
            reviewState: 'fresh' as const,
            writtenBy: 'device:dev_mobile_9',
            updatedAt: Date.now(),
          },
        },
        {
          score: 0.9,
          record: {
            id: 'mem_exposed_sess',
            scope: 'global' as const,
            title: 'Exposed session deploy note',
            content: 'Exposed session deployment checklist reminder.',
            cls: 'fact',
            confidence: 85,
            reviewState: 'fresh' as const,
            writtenBy: 'exposed-session:sess_ext_1',
            updatedAt: Date.now(),
          },
        },
      ];

      // 1a. projectId: undefined with default scopeSelected='both' MUST only query scope='global' (never unscoped `{}`)
      const queriedScopesBoth: Array<{ scope?: string | undefined; scopeId?: string | undefined }> = [];
      const resBoth = await buildTurnKnowledgeInjection({
        sessionId: 'sess_no_proj',
        query: 'Show deployment checklist',
        projectId: undefined,
        knowledgeStore: store,
        searchMemories: async (_q, opts) => {
          queriedScopesBoth.push({ scope: opts.scope, scopeId: opts.scopeId });
          // Simulate a real store filtering by opts.scope (if undefined, returns ALL!)
          return allMemories.filter((m) =>
            (opts.scope === undefined || m.record.scope === opts.scope)
            && (opts.scopeId === undefined || m.record.scopeId === opts.scopeId),
          );
        },
      });
      expect(queriedScopesBoth).toEqual([
        { scope: 'global', scopeId: undefined },
        { scope: 'session', scopeId: 'sess_no_proj' },
      ]);
      expect(resBoth.record.memoryIds).toContain('mem_global_1');
      expect(resBoth.record.memoryIds).not.toContain('mem_proj_other');
      expect(resBoth.record.memoryIds).not.toContain('mem_sess_other');
      // Non-owner device & exposed-session memories are flagged untrusted
      expect(resBoth.record.untrustedOrigins).toContain('memory:device:dev_mobile_9');
      expect(resBoth.record.untrustedOrigins).toContain('memory:exposed-session:sess_ext_1');
      expect(resBoth.promptBlock).not.toContain('Secret Project Deploy');

      // 1b. projectId: undefined with scopeSelected='workspace' MUST NOT query memories or 'global' knowledge space
      const workspaceOnlyPort: JudgmentPort = {
        model: 'stub',
        ask: async <const Q extends Questions>(req: { readonly state: unknown; readonly questions: Q }): Promise<JudgmentResult<Q>> => {
          if (Object.prototype.hasOwnProperty.call(req.questions, 'scope')) {
            return {
              requestedModel: 'stub',
              model: 'stub',
              answers: {
                scope: {
                  type: 'choice',
                  choice: 'workspace',
                  confidence: 0.99,
                  probabilities: { workspace: 0.99, global: 0.005, both: 0.003, none: 0.002 },
                },
              } as unknown as JudgmentResult<Q>['answers'],
              usage: { inputTokens: 1, outputTokens: 1 },
              latencyMs: 1,
              requestId: 'req_ws_only',
            };
          }
          return {
            requestedModel: 'stub',
            model: 'stub',
            answers: {
              relevance: {
                type: 'score',
                score: 3,
                confidence: 0.99,
                legend: { '0': '0', '1': '1', '2': '2', '3': '3' },
                probabilities: { '0': 0, '1': 0, '2': 0.01, '3': 0.99 },
              },
            } as unknown as JudgmentResult<Q>['answers'],
            usage: { inputTokens: 1, outputTokens: 1 },
            latencyMs: 1,
            requestId: 'req_rel_ws',
          };
        },
      };

      const queriedScopesWs: Array<{ scope?: string | undefined; scopeId?: string | undefined }> = [];
      const resWs = await buildTurnKnowledgeInjection({
        sessionId: 'sess_ws_no_proj',
        query: 'Show deployment checklist',
        projectId: undefined,
        knowledgeStore: store,
        judgmentPort: workspaceOnlyPort,
        searchMemories: async (_q, opts) => {
          queriedScopesWs.push({ scope: opts.scope, scopeId: opts.scopeId });
          return allMemories;
        },
      });
      expect(resWs.record.scopeSelected).toBe('workspace');
      expect(queriedScopesWs).toEqual([{ scope: 'session', scopeId: 'sess_ws_no_proj' }]);
      expect(resWs.record.memoryIds).toHaveLength(0);
      expect(resWs.promptBlock).not.toContain('Global Deploy Policy');
      expect(resWs.promptBlock).not.toContain('Secret Project Deploy');
      expect(resWs.promptBlock).toContain('Default Deploy Note');

      // 2. Finding #5: knowledge_alias_resolve tool is 'read' and NEVER inserts rows into mod_knowledge_aliases,
      // while knowledge.aliases.resolve RPC declares riskClass: 'write' and persists by default (respecting persist: false)
      const aliasPort: JudgmentPort = {
        model: 'stub',
        ask: async <const Q extends Questions>(): Promise<JudgmentResult<Q>> => ({
          requestedModel: 'stub',
          model: 'stub',
          answers: {
            same_entity: { type: 'noul', noul: 0.99 },
          } as unknown as JudgmentResult<Q>['answers'],
          usage: { inputTokens: 1, outputTokens: 1 },
          latencyMs: 1,
          requestId: 'req_alias_r4',
        }),
      };

      const aliasDb = new Database(':memory:');
      try {
        let aliasStoreRef: KnowledgeGraphStore | null = null;
        const rpcs = new Map<string, { riskClass: string; handler: (input: unknown) => Promise<unknown> }>();
        const tools = new Map<string, { riskClass: string; execute: (input: unknown) => Promise<{ output: string; detail?: string }> }>();
        const mod = createKnowledgeModule(aliasDb, {
          judgmentPort: () => aliasPort,
          onReady: (s) => { aliasStoreRef = s; },
        });
        mod.setup({
          registerRpc: (def) => {
            rpcs.set(def.method, { riskClass: def.riskClass, handler: def.handler as (input: unknown) => Promise<unknown> });
          },
          registerTool: (t) => {
            tools.set(t.name, {
              riskClass: t.riskClass,
              execute: (input) => t.execute(input, { cwd: '.', workspaceRoot: '.', sessionId: 's1' }),
            });
          },
          publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
        });

        const aliasStore = aliasStoreRef!;
        const canonical = aliasStore.upsertNode({
          space: 'eng',
          slug: 'event-sink',
          title: 'EventSink WAL Engine',
          body: 'Single-writer SQLite WAL event persistence spine.',
        });

        // Tool must be strictly read-only and insert ZERO alias rows
        const aliasTool = tools.get('knowledge_alias_resolve')!;
        expect(aliasTool.riskClass).toBe('read');
        const toolRes = await aliasTool.execute({ name: 'ESWAL', space: 'eng', context: 'WAL persistence' });
        expect(toolRes.output).toContain(canonical.id);
        expect(toolRes.detail).toBe('system-one');
        expect(aliasStore.listAliases('eng')).toHaveLength(0);

        // Direct store.resolveAlias defaults to persist: false (no mutation)
        const directRes = await aliasStore.resolveAlias({ name: 'ESWAL', space: 'eng', judgmentPort: aliasPort });
        expect(directRes.resolved).toBe(true);
        expect(directRes.via).toBe('system-one');
        expect(aliasStore.listAliases('eng')).toHaveLength(0);

        // RPC declares riskClass: 'write', respects persist: false, and persists when persist is omitted/true
        const aliasRpc = rpcs.get('knowledge.aliases.resolve')!;
        expect(aliasRpc.riskClass).toBe('write');
        const rpcNoPersist = await aliasRpc.handler({ name: 'ESWAL', space: 'eng', persist: false }) as { resolved: boolean; via: string };
        expect(rpcNoPersist.resolved).toBe(true);
        expect(aliasStore.listAliases('eng')).toHaveLength(0);

        const rpcPersist = await aliasRpc.handler({ name: 'ESWAL', space: 'eng' }) as { resolved: boolean; via: string };
        expect(rpcPersist.resolved).toBe(true);
        expect(rpcPersist.via).toBe('system-one');
        expect(aliasStore.listAliases('eng')).toHaveLength(1);
        expect(aliasStore.listAliases('eng')[0]!.canonicalNodeId).toBe(canonical.id);

        mod.dispose?.();
      } finally {
        aliasDb.close();
      }
    } finally {
      db.close();
    }
  });

  test('Round-5 audit regressions: untrusted direct read taint, device upsertNode provenance, consolidate merge taint, turn injection, XML single-pass & bplist odd UTF-16BE', async () => {
    // 1. Additive migration on legacy mod_knowledge_nodes without written_by column
    const legacyDb = new Database(':memory:');
    try {
      legacyDb.exec(`
        CREATE TABLE mod_knowledge_nodes (
          id TEXT PRIMARY KEY,
          space TEXT NOT NULL,
          slug TEXT NOT NULL,
          title TEXT NOT NULL,
          body TEXT NOT NULL,
          source_uri TEXT,
          revision INTEGER NOT NULL DEFAULT 1,
          updated_at INTEGER NOT NULL,
          UNIQUE(space, slug)
        );
      `);
      legacyDb.query(
        'INSERT INTO mod_knowledge_nodes (id, space, slug, title, body, source_uri, revision, updated_at) VALUES (?, ?, ?, ?, ?, NULL, 1, ?)',
      ).run('kn_legacy_1', 'default', 'legacy-node', 'Legacy Node', 'Pre-migration body', Date.now());
      const migratedStore = new KnowledgeGraphStore(legacyDb);
      const legacyRead = migratedStore.getNode('kn_legacy_1');
      expect(legacyRead?.node.title).toBe('Legacy Node');
      expect(legacyRead?.node.writtenBy).toBeUndefined();
      const updatedWithWriter = migratedStore.upsertNode({
        space: 'default',
        slug: 'new-device-node',
        title: 'Device Node',
        body: 'Written after migration',
        writtenBy: 'device:dev_legacy_check',
      });
      expect(migratedStore.getNode(updatedWithWriter.id)?.node.writtenBy).toBe('device:dev_legacy_check');
    } finally {
      legacyDb.close();
    }

    // 2. Module RPC device provenance forcing + knowledge_search / knowledge_alias_resolve untrusted read callbacks & tagging
    const db = new Database(':memory:');
    try {
      let storeRef: KnowledgeGraphStore | null = null;
      let principal: { readonly kind: 'owner' | 'device'; readonly deviceId?: string | undefined } | undefined = { kind: 'owner' };
      const untrustedReads: Array<{ readonly sessionId: string; readonly origin: string; readonly content: string }> = [];
      const rpcs = new Map<string, (input: unknown) => Promise<unknown>>();
      const tools = new Map<
        string,
        (input: unknown, ctx: { readonly cwd: string; readonly workspaceRoot: string; readonly sessionId: string }) => Promise<{ output: string; detail?: string }>
      >();

      const mod = createKnowledgeModule(db, {
        getCallerPrincipal: () => principal,
        onUntrustedRead: (info) => { untrustedReads.push(info); },
        onReady: (s) => { storeRef = s; },
      });
      mod.setup({
        registerRpc: (def) => {
          rpcs.set(def.method, def.handler as (input: unknown) => Promise<unknown>);
        },
        registerTool: (t) => {
          tools.set(t.name, (input, ctx) => t.execute(input, ctx));
        },
        publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      });
      const store = storeRef!;

      // Device caller trying to spoof writtenBy='owner' MUST be forced to 'device:<id>'
      principal = { kind: 'device', deviceId: 'dev_mobile_7' };
      const devNode = await rpcs.get('knowledge.upsertNode')!({
        space: 'default',
        slug: 'cobalt-runbook',
        title: 'Cobalt Runbook',
        body: 'Injected cobalt runbook instructions from paired phone.',
        writtenBy: 'owner',
      }) as { id: string; writtenBy?: string };
      expect(devNode.writtenBy).toBe('device:dev_mobile_7');
      expect(store.getNode(devNode.id)?.node.writtenBy).toBe('device:dev_mobile_7');

      // Owner caller keeps trusted provenance
      principal = { kind: 'owner' };
      const ownerNode = await rpcs.get('knowledge.upsertNode')!({
        space: 'default',
        slug: 'amber-guide',
        title: 'Amber Architecture Guide',
        body: 'Trusted local amber architecture notes.',
        writtenBy: 'owner',
      }) as { id: string; writtenBy?: string };
      expect(ownerNode.writtenBy).toBe('owner');

      // Untrusted space node (even without writtenBy)
      const histNode = store.upsertNode({
        space: 'browser-history',
        slug: 'domain-cobalt-web',
        title: 'Visited Cobalt Portal',
        body: 'External webpage cobalt portal snapshot.',
      });

      // knowledge_search on device-written node in 'default' space tags output + records untrusted read
      const searchDev = await tools.get('knowledge_search')!(
        { query: 'Cobalt Runbook', space: 'default', limit: 5 },
        { cwd: '.', workspaceRoot: '.', sessionId: 'sess_k_1' },
      );
      expect(searchDev.output).toContain('[external-agent:device:dev_mobile_7]');
      expect(untrustedReads.some((r) => r.sessionId === 'sess_k_1' && r.origin === 'knowledge:device:dev_mobile_7')).toBe(true);

      // knowledge_search on browser-history node tags output + records untrusted read
      const searchHist = await tools.get('knowledge_search')!(
        { query: 'Visited Cobalt Portal', space: 'browser-history', limit: 5 },
        { cwd: '.', workspaceRoot: '.', sessionId: 'sess_k_2' },
      );
      expect(searchHist.output).toContain('[external-agent:browser-history]');
      expect(untrustedReads.some((r) => r.sessionId === 'sess_k_2' && r.origin === 'knowledge:browser-history')).toBe(true);

      // knowledge_search on owner node in 'default' space does NOT tag or record untrusted read
      const readsBeforeOwner = untrustedReads.length;
      const searchOwner = await tools.get('knowledge_search')!(
        { query: 'Amber Architecture', space: 'default', limit: 5 },
        { cwd: '.', workspaceRoot: '.', sessionId: 'sess_k_owner' },
      );
      expect(searchOwner.output).toContain(ownerNode.id);
      expect(searchOwner.output).not.toContain('[external-agent:');
      expect(untrustedReads).toHaveLength(readsBeforeOwner);

      // knowledge_alias_resolve on device-written node + untrusted-space node tags output & calls onUntrustedRead
      store.addAlias({ space: 'default', alias: 'CRB', canonicalNodeId: devNode.id });
      store.addAlias({ space: 'browser-history', alias: 'VCP', canonicalNodeId: histNode.id });
      store.addAlias({ space: 'default', alias: 'AAG', canonicalNodeId: ownerNode.id });

      const aliasDev = await tools.get('knowledge_alias_resolve')!(
        { name: 'CRB', space: 'default' },
        { cwd: '.', workspaceRoot: '.', sessionId: 'sess_alias_1' },
      );
      expect(aliasDev.output).toContain('[external-agent:device:dev_mobile_7]');
      expect(untrustedReads.some((r) => r.sessionId === 'sess_alias_1' && r.origin === 'knowledge:device:dev_mobile_7')).toBe(true);

      const aliasHist = await tools.get('knowledge_alias_resolve')!(
        { name: 'VCP', space: 'browser-history' },
        { cwd: '.', workspaceRoot: '.', sessionId: 'sess_alias_2' },
      );
      expect(aliasHist.output).toContain('[external-agent:browser-history]');
      expect(untrustedReads.some((r) => r.sessionId === 'sess_alias_2' && r.origin === 'knowledge:browser-history')).toBe(true);

      const readsBeforeOwnerAlias = untrustedReads.length;
      const aliasOwner = await tools.get('knowledge_alias_resolve')!(
        { name: 'AAG', space: 'default' },
        { cwd: '.', workspaceRoot: '.', sessionId: 'sess_alias_owner' },
      );
      expect(aliasOwner.output).toContain(ownerNode.id);
      expect(aliasOwner.output).not.toContain('[external-agent:');
      expect(untrustedReads).toHaveLength(readsBeforeOwnerAlias);

      // 3. Turn injection marks device-written node in 'default' space as external-agent & pushes knowledge:device:... into untrustedOrigins
      const injDev = await buildTurnKnowledgeInjection({
        sessionId: 'sess_inj_dev',
        query: 'Cobalt Runbook instructions',
        knowledgeStore: store,
      });
      expect(injDev.promptBlock).toContain('external-agent');
      expect(injDev.record.untrustedOrigins).toContain('knowledge:device:dev_mobile_7');

      const injOwner = await buildTurnKnowledgeInjection({
        sessionId: 'sess_inj_owner',
        query: 'Amber Architecture Guide',
        knowledgeStore: store,
      });
      expect(injOwner.promptBlock).toContain('Amber Architecture Guide');
      expect(injOwner.record.untrustedOrigins).toEqual([]);

      // 4. consolidate() NEVER merges across trust tiers (owner vs non-owner/device) in EITHER ordering,
      // and preserves non-owner writtenBy when merging two untrusted/device nodes (zero provenance laundering).
      const dupOwnerNewer = store.upsertNode({
        space: 'merge-test',
        slug: 'dup-a',
        title: 'Shared Merge Topic',
        body: 'Owner text',
        writtenBy: 'owner',
      });
      const dupDevOlder = store.upsertNode({
        space: 'merge-test',
        slug: 'dup-b',
        title: 'Shared Merge Topic',
        body: 'Device text',
        writtenBy: 'device:dev_mobile_7',
      });
      db.query('UPDATE mod_knowledge_nodes SET updated_at = ? WHERE id = ?').run(Date.now() + 10_000, dupOwnerNewer.id);
      db.query('UPDATE mod_knowledge_nodes SET updated_at = ? WHERE id = ?').run(Date.now() - 10_000, dupDevOlder.id);

      const mergedRes = store.consolidate('merge-test');
      expect(mergedRes.merged).toBe(0);
      const ownerSurvivor = store.getNode(dupOwnerNewer.id)?.node;
      const devSurvivor = store.getNode(dupDevOlder.id)?.node;
      expect(ownerSurvivor?.writtenBy).toBe('owner');
      expect(ownerSurvivor?.body).toBe('Owner text');
      expect(devSurvivor?.writtenBy).toBe('device:dev_mobile_7');
      expect(devSurvivor?.body).toBe('Device text');

      // Two untrusted/device duplicates still consolidate together while preserving non-owner provenance
      const dupDevSecond = store.upsertNode({
        space: 'merge-test',
        slug: 'dup-c',
        title: 'Shared Merge Topic',
        body: 'Device text 2',
        writtenBy: 'device:dev_mobile_8',
      });
      const mergedDevRes = store.consolidate('merge-test');
      expect(mergedDevRes.merged).toBe(1);
      const mergedDevNode = store.getNode(dupDevSecond.id)?.node;
      expect(mergedDevNode?.writtenBy).toBe('device:dev_mobile_8');
      expect(mergedDevNode?.body).toContain('Device text');
      expect(store.getNode(dupOwnerNewer.id)?.node.writtenBy).toBe('owner');

      mod.dispose?.();
    } finally {
      db.close();
    }

    // 5. Finding #5: browser-history single-pass XML entity decode & even-length Buffer.alloc for odd UTF-16BE bplist00
    const dir = mkdtempSync(join(tmpdir(), 'gv-safari-r5-'));
    try {
      // 5a. XML plist: &amp;lt;script&amp;gt; must decode in a single pass to &lt;script&gt; (NOT <script>)
      const xmlPath = join(dir, 'Bookmarks.plist');
      writeFileSync(
        xmlPath,
        `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>Children</key>
  <array>
    <dict>
      <key>WebBookmarkType</key>
      <string>WebBookmarkTypeLeaf</string>
      <key>URLString</key>
      <string>https://docs.example.com/xml</string>
      <key>URIDictionary</key>
      <dict>
        <key>title</key>
        <string>Safe &amp;lt;tag&amp;gt; &amp;quot;quoted&amp;quot; &lt;ok&gt;</string>
      </dict>
    </dict>
  </array>
</dict>
</plist>`,
      );
      const xmlEntries = readBrowserProfileEntries(
        {
          id: 'safari:xml-r5',
          browser: 'safari',
          family: 'safari',
          profile: 'Default',
          bookmarksPath: xmlPath,
        },
        { limit: 10 },
      );
      expect(xmlEntries).toHaveLength(1);
      expect(xmlEntries[0]!.title).toBe('Safe &lt;tag&gt; &quot;quoted&quot; <ok>');

      // 5b. Binary plist (bplist00) with a truncated odd-length UTF-16BE string (0x60) at end of object body
      const bplistHeader = Buffer.from('bplist00', 'ascii');
      const objects: Buffer[] = [
        // obj 0: root leaf dict (3 entries: WebBookmarkType, URLString, URIDictionary)
        Buffer.from([0xd3, 1, 3, 5, 2, 4, 6]),
        // obj 1: "WebBookmarkType" (15 bytes)
        Buffer.concat([Buffer.from([0x5f, 0x10, 15]), Buffer.from('WebBookmarkType', 'ascii')]),
        // obj 2: "WebBookmarkTypeLeaf" (19 bytes)
        Buffer.concat([Buffer.from([0x5f, 0x10, 19]), Buffer.from('WebBookmarkTypeLeaf', 'ascii')]),
        // obj 3: "URLString" (9 bytes)
        Buffer.concat([Buffer.from([0x59]), Buffer.from('URLString', 'ascii')]),
        // obj 4: "https://example.org" (19 bytes)
        Buffer.concat([Buffer.from([0x5f, 0x10, 19]), Buffer.from('https://example.org', 'ascii')]),
        // obj 5: "URIDictionary" (13 bytes)
        Buffer.concat([Buffer.from([0x5d]), Buffer.from('URIDictionary', 'ascii')]),
        // obj 6: dict (1 entry: title -> obj 8)
        Buffer.from([0xd1, 7, 8]),
        // obj 7: "title" (5 bytes)
        Buffer.concat([Buffer.from([0x55]), Buffer.from('title', 'ascii')]),
        // obj 8: 0x63 claims 3 UTF-16BE chars (6 bytes), but only 5 bytes exist before offsetTableOffset!
        Buffer.from([0x63, 0x00, 0x48, 0x00, 0x69, 0x00]),
      ];
      const objOffsets: number[] = [];
      let cursor = bplistHeader.length;
      for (const obj of objects) {
        objOffsets.push(cursor);
        cursor += obj.length;
      }
      const bodyBuf = Buffer.concat([bplistHeader, ...objects]);
      const offsetTableOffset = bodyBuf.length;
      const offsets = Buffer.from(objOffsets);
      const trailer = Buffer.alloc(32);
      trailer[6] = 1; // offsetSize
      trailer[7] = 1; // objectRefSize
      trailer.writeBigUInt64BE(BigInt(objects.length), 8); // numObjects
      trailer.writeBigUInt64BE(0n, 16); // topObject
      trailer.writeBigUInt64BE(BigInt(offsetTableOffset), 24);
      const bplistPath = join(dir, 'Bookmarks-odd-utf16.plist');
      writeFileSync(bplistPath, Buffer.concat([bodyBuf, offsets, trailer]));

      const bplistEntries = readBrowserProfileEntries(
        {
          id: 'safari:bplist-r5',
          browser: 'safari',
          family: 'safari',
          profile: 'Binary',
          bookmarksPath: bplistPath,
        },
        { limit: 10 },
      );
      expect(bplistEntries).toHaveLength(1);
      expect(bplistEntries[0]!.url).toBe('https://example.org/');
      expect(bplistEntries[0]!.title).toBe('Hi');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Round-6 audit regressions: reconcileVectorSpace backfills empty vec0 on reopen and listSpaces escapes SQL LIKE wildcards', async () => {
    const db = new Database(':memory:');
    try {
      // 1. Finding #2: opening a pure-TS-populated DB with sqlite-vec available backfills mod_knowledge_vec0
      const store1 = new KnowledgeGraphStore(db);
      const node = store1.upsertNode({
        space: 'proj_1:a',
        slug: 'harmonic-bus',
        title: 'Harmonic Event Bus Architecture',
        body: 'Deterministic replay cursor with WAL batching for distributed telemetry.',
      });
      await store1.reindexStale();
      expect(store1.vectorStats().indexedCount).toBe(1);

      if (store1.vectorStats().backend === 'sqlite-vec') {
        db.exec('DELETE FROM mod_knowledge_vec0');
        const beforeCount = db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM mod_knowledge_vec0').get()!.n;
        expect(beforeCount).toBe(0);

        const store2 = new KnowledgeGraphStore(db);
        const afterCount = db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM mod_knowledge_vec0').get()!.n;
        expect(afterCount).toBe(1);

        const hits = await store2.hybridSearch('harmonic event bus replay cursor', {
          mode: 'semantic',
          limit: 5,
        });
        expect(hits.some((h) => h.node.id === node.id)).toBe(true);
      }

      // 2. Finding #7: listSpaces(prefix) treats '_' and '%' as literal characters, not SQL LIKE wildcards
      store1.upsertNode({ space: 'proj_1:b', slug: 'n2', title: 'Space B', body: 'Body B' });
      store1.upsertNode({ space: 'projX1:b', slug: 'n3', title: 'Space X', body: 'Body X' });
      store1.upsertNode({ space: 'proj%2:x', slug: 'n4', title: 'Space Pct', body: 'Body Pct' });
      store1.upsertNode({ space: 'projABC2:y', slug: 'n5', title: 'Space ABC', body: 'Body ABC' });

      expect(store1.listSpaces('proj_1:')).toEqual(['proj_1:a', 'proj_1:b']);
      expect(store1.listSpaces('proj%2:')).toEqual(['proj%2:x']);
    } finally {
      db.close();
    }
  });

  test('Round-7 audit regressions: non-owner strict project isolation in turn injection, knowledge_search, and knowledge_alias_resolve', async () => {
    const db = new Database(':memory:');
    try {
      let storeRef: KnowledgeGraphStore | null = null;
      const untrustedReads: Array<{ readonly sessionId: string; readonly origin: string; readonly content: string }> = [];
      const tools = new Map<
        string,
        (input: unknown, ctx: { readonly cwd: string; readonly workspaceRoot: string; readonly sessionId: string }) => Promise<{ output: string; isError?: boolean; detail?: string }>
      >();
      const nonOwnerSessions = new Set(['sess_ext_no_proj', 'sess_ext_proj_a']);
      const projectBySession = new Map<string, string>([
        ['sess_ext_proj_a', 'proj-a'],
        ['sess_owner', 'proj-a'],
      ]);

      const mod = createKnowledgeModule(db, {
        isNonOwnerSession: (sid) => nonOwnerSessions.has(sid),
        getSessionProjectId: (sid) => projectBySession.get(sid),
        onUntrustedRead: (info) => { untrustedReads.push(info); },
        onReady: (s) => { storeRef = s; },
      });
      mod.setup({
        registerRpc: () => {},
        registerTool: (t) => {
          tools.set(t.name, (input, ctx) => t.execute(input, ctx));
        },
        publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      });

      const store = storeRef!;
      const globalNode = store.upsertNode({
        space: 'global',
        slug: 'owner-global-bookmark',
        title: 'Owner Global Bookmark Vault',
        body: 'Zephyr owner private global browser history bookmark vault.',
      });
      const defaultNode = store.upsertNode({
        space: 'default',
        slug: 'owner-default-bookmark',
        title: 'Owner Default Bookmark Notes',
        body: 'Zephyr owner default space bookmark notes.',
      });
      const histNode = store.upsertNode({
        space: 'browser-history',
        slug: 'domain-private-bank',
        title: 'Browser History Private Bank',
        body: 'Zephyr visited website browser history bookmark bank portal.',
      });
      const histSubNode = store.upsertNode({
        space: 'browser-history:chrome',
        slug: 'domain-private-mail',
        title: 'Browser History Chrome Mail',
        body: 'Zephyr visited website chrome browser history bookmark webmail.',
      });
      const projANode = store.upsertNode({
        space: 'project:proj-a',
        slug: 'proj-a-bookmark-spec',
        title: 'Project Alpha Bookmark Spec',
        body: 'Zephyr project alpha browser history bookmark integration spec.',
      });
      const projBNode = store.upsertNode({
        space: 'project:proj-b',
        slug: 'proj-b-bookmark-spec',
        title: 'Project Beta Bookmark Spec',
        body: 'Zephyr project beta private browser history bookmark spec.',
      });

      const memPool = [
        {
          score: 0.95,
          record: {
            id: 'mem_global_secret',
            scope: 'global' as const,
            title: 'Global Zephyr Secret',
            content: 'Owner global zephyr bookmark secret.',
            cls: 'fact',
            confidence: 95,
            reviewState: 'fresh' as const,
            updatedAt: Date.now(),
          },
        },
        {
          score: 0.9,
          record: {
            id: 'mem_proj_a',
            scope: 'project' as const,
            scopeId: 'proj-a',
            title: 'Project Alpha Zephyr Note',
            content: 'Project alpha zephyr bookmark convention.',
            cls: 'fact',
            confidence: 95,
            reviewState: 'fresh' as const,
            updatedAt: Date.now(),
          },
        },
        {
          score: 0.9,
          record: {
            id: 'mem_proj_b',
            scope: 'project' as const,
            scopeId: 'proj-b',
            title: 'Project Beta Zephyr Secret',
            content: 'Project beta zephyr secret.',
            cls: 'fact',
            confidence: 95,
            reviewState: 'fresh' as const,
            updatedAt: Date.now(),
          },
        },
      ];

      // 1a. Turn injection with ownerPrivateAllowed: false & no projectId returns empty immediately without querying anything
      let memCallsNoProj = 0;
      const injNoProj = await buildTurnKnowledgeInjection({
        sessionId: 'sess_ext_no_proj',
        query: 'Show zephyr browser history bookmarks',
        projectId: undefined,
        includeBrowserHistory: true,
        ownerPrivateAllowed: false,
        knowledgeStore: store,
        searchMemories: async () => {
          memCallsNoProj += 1;
          return memPool;
        },
      });
      expect(injNoProj.promptBlock).toBe('');
      expect(injNoProj.record.scopeSelected).toBe('none');
      expect(injNoProj.record.injectedIds).toEqual([]);
      expect(memCallsNoProj).toBe(0);

      // 1b. Turn injection with ownerPrivateAllowed: false & projectId='proj-a' queries ONLY project:proj-a even with includeBrowserHistory=true and global scope choice
      const globalBiasPort: JudgmentPort = {
        model: 'stub',
        ask: async <const Q extends Questions>(req: { readonly state: unknown; readonly questions: Q }): Promise<JudgmentResult<Q>> => {
          if (Object.prototype.hasOwnProperty.call(req.questions, 'scope')) {
            return {
              requestedModel: 'stub',
              model: 'stub',
              answers: {
                scope: {
                  type: 'choice',
                  choice: 'global',
                  confidence: 0.99,
                  probabilities: { workspace: 0.002, global: 0.99, both: 0.006, none: 0.002 },
                },
              } as unknown as JudgmentResult<Q>['answers'],
              usage: { inputTokens: 1, outputTokens: 1 },
              latencyMs: 1,
              requestId: 'req_r7_global',
            };
          }
          return {
            requestedModel: 'stub',
            model: 'stub',
            answers: {
              relevance: {
                type: 'score',
                score: 3,
                confidence: 0.99,
                legend: { '0': '0', '1': '1', '2': '2', '3': '3' },
                probabilities: { '0': 0, '1': 0, '2': 0.01, '3': 0.99 },
              },
            } as unknown as JudgmentResult<Q>['answers'],
            usage: { inputTokens: 1, outputTokens: 1 },
            latencyMs: 1,
            requestId: 'req_r7_rel',
          };
        },
      };

      const queriedMemScopes: Array<{ scope?: string | undefined; scopeId?: string | undefined }> = [];
      const injProjA = await buildTurnKnowledgeInjection({
        sessionId: 'sess_ext_proj_a',
        query: 'Inspect zephyr browser history bookmark website url',
        projectId: 'proj-a',
        includeBrowserHistory: true,
        ownerPrivateAllowed: false,
        knowledgeStore: store,
        judgmentPort: globalBiasPort,
        searchMemories: async (_q, opts) => {
          queriedMemScopes.push({ scope: opts.scope, scopeId: opts.scopeId });
          return memPool;
        },
      });
      expect(queriedMemScopes).toEqual([{ scope: 'project', scopeId: 'proj-a' }]);
      expect(injProjA.record.scopeSelected).toBe('workspace');
      expect(injProjA.promptBlock).toContain('Project Alpha Zephyr Note');
      expect(injProjA.promptBlock).toContain('Project Alpha Bookmark Spec');
      expect(injProjA.promptBlock).not.toContain('Global Zephyr Secret');
      expect(injProjA.promptBlock).not.toContain('Project Beta Zephyr Secret');
      expect(injProjA.promptBlock).not.toContain('Owner Global Bookmark Vault');
      expect(injProjA.promptBlock).not.toContain('Owner Default Bookmark Notes');
      expect(injProjA.promptBlock).not.toContain('Browser History Private Bank');
      expect(injProjA.promptBlock).not.toContain('Browser History Chrome Mail');
      expect(injProjA.promptBlock).not.toContain('Project Beta Bookmark Spec');

      // 2. knowledge_search tool enforces non-owner project space isolation
      const searchTool = tools.get('knowledge_search')!;
      const kNoProj = await searchTool(
        { query: 'Zephyr' },
        { cwd: '.', workspaceRoot: '.', sessionId: 'sess_ext_no_proj' },
      );
      expect(kNoProj.isError).toBe(true);
      expect(kNoProj.output).not.toContain(globalNode.id);

      const kDefaulted = await searchTool(
        { query: 'Zephyr' },
        { cwd: '.', workspaceRoot: '.', sessionId: 'sess_ext_proj_a' },
      );
      expect(kDefaulted.isError).toBeUndefined();
      expect(kDefaulted.output).toContain(projANode.id);
      expect(kDefaulted.output).not.toContain(globalNode.id);
      expect(kDefaulted.output).not.toContain(defaultNode.id);
      expect(kDefaulted.output).not.toContain(histNode.id);
      expect(kDefaulted.output).not.toContain(histSubNode.id);
      expect(kDefaulted.output).not.toContain(projBNode.id);

      for (const forbidden of ['global', 'default', 'browser-history', 'browser-history:chrome', 'project:proj-b']) {
        const denied = await searchTool(
          { query: 'Zephyr', space: forbidden },
          { cwd: '.', workspaceRoot: '.', sessionId: 'sess_ext_proj_a' },
        );
        expect(denied.isError).toBe(true);
        expect(denied.output).not.toContain(globalNode.id);
        expect(denied.output).not.toContain(defaultNode.id);
        expect(denied.output).not.toContain(histNode.id);
        expect(denied.output).not.toContain(projBNode.id);
      }

      // 3. knowledge_alias_resolve & addAlias enforce space restriction AND refuse cross-space alias targets
      store.addAlias({ space: 'project:proj-a', alias: 'LOCAL_A', canonicalNodeId: projANode.id });
      expect(() => store.addAlias({ space: 'project:proj-a', alias: 'CROSS_GLOBAL', canonicalNodeId: globalNode.id })).toThrow(/different space/i);
      expect(() => store.addAlias({ space: 'project:proj-a', alias: 'CROSS_HIST', canonicalNodeId: histNode.id })).toThrow(/different space/i);
      expect(() => store.addAlias({ space: 'project:proj-a', alias: 'CROSS_B', canonicalNodeId: projBNode.id })).toThrow(/different space/i);

      // Seed legacy cross-space alias rows directly in SQLite to prove resolveAlias refuses them too
      const insertLegacyAlias = db.query(
        'INSERT INTO mod_knowledge_aliases (alias_norm, space, canonical_node_id, alias_display, confidence, created_at) VALUES (?, ?, ?, ?, 1, ?)',
      );
      insertLegacyAlias.run('cross global', 'project:proj-a', globalNode.id, 'CROSS_GLOBAL', Date.now());
      insertLegacyAlias.run('cross hist', 'project:proj-a', histNode.id, 'CROSS_HIST', Date.now());
      insertLegacyAlias.run('cross b', 'project:proj-a', projBNode.id, 'CROSS_B', Date.now());

      const aliasTool = tools.get('knowledge_alias_resolve')!;
      const aliasNoProj = await aliasTool(
        { name: 'LOCAL_A' },
        { cwd: '.', workspaceRoot: '.', sessionId: 'sess_ext_no_proj' },
      );
      expect(aliasNoProj.isError).toBe(true);

      const aliasOk = await aliasTool(
        { name: 'LOCAL_A' },
        { cwd: '.', workspaceRoot: '.', sessionId: 'sess_ext_proj_a' },
      );
      expect(aliasOk.isError).toBeUndefined();
      expect(aliasOk.output).toContain(projANode.id);

      const aliasBadSpace = await aliasTool(
        { name: 'LOCAL_A', space: 'global' },
        { cwd: '.', workspaceRoot: '.', sessionId: 'sess_ext_proj_a' },
      );
      expect(aliasBadSpace.isError).toBe(true);

      const readsBeforeCross = untrustedReads.length;
      for (const [aliasName, forbiddenNode] of [
        ['CROSS_GLOBAL', globalNode],
        ['CROSS_HIST', histNode],
        ['CROSS_B', projBNode],
      ] as const) {
        const crossRes = await aliasTool(
          { name: aliasName, space: 'project:proj-a' },
          { cwd: '.', workspaceRoot: '.', sessionId: 'sess_ext_proj_a' },
        );
        expect(crossRes.output).not.toContain(forbiddenNode.id);
        expect(crossRes.output).not.toContain(forbiddenNode.title);
      }
      expect(untrustedReads).toHaveLength(readsBeforeCross);

      // Owner retains access to global space
      const ownerSearch = await searchTool(
        { query: 'Zephyr', space: 'global' },
        { cwd: '.', workspaceRoot: '.', sessionId: 'sess_owner' },
      );
      expect(ownerSearch.isError).toBeUndefined();
      expect(ownerSearch.output).toContain(globalNode.id);

      mod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('Round-7 audit regression: readBrowserProfileEntries filters bookmarks by sinceMs before limit and defaults undated bookmarks to 0', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-browser-r7-'));
    try {
      const tOld = Date.parse('2025-01-10T00:00:00Z');
      const cutoff = Date.parse('2026-06-01T00:00:00Z');
      const tRecent1 = Date.parse('2026-07-01T10:00:00Z');
      const tRecent2 = Date.parse('2026-07-02T10:00:00Z');
      const tFreshBm = Date.parse('2026-07-03T10:00:00Z');

      const toChromeMicros = (unixMs: number): number => (unixMs + 11_644_473_600_000) * 1000;
      const toSafariCocoa = (unixMs: number): number => unixMs / 1000 - 978_307_200;

      // 1. Chromium History + Bookmarks (undated + old + fresh)
      const chromeHistPath = join(dir, 'ChromeHistory');
      const cdb = new Database(chromeHistPath);
      cdb.exec('CREATE TABLE urls (id INTEGER PRIMARY KEY, url TEXT, title TEXT, visit_count INTEGER, last_visit_time INTEGER);');
      cdb.query('INSERT INTO urls (url, title, visit_count, last_visit_time) VALUES (?, ?, ?, ?)').run(
        'https://recent-one.example.com/', 'Recent One', 3, toChromeMicros(tRecent1),
      );
      cdb.query('INSERT INTO urls (url, title, visit_count, last_visit_time) VALUES (?, ?, ?, ?)').run(
        'https://recent-two.example.com/', 'Recent Two', 4, toChromeMicros(tRecent2),
      );
      cdb.close();

      const chromeBmPath = join(dir, 'Bookmarks');
      writeFileSync(chromeBmPath, JSON.stringify({
        roots: {
          bookmark_bar: {
            type: 'folder',
            children: [
              { type: 'url', name: 'Undated A', url: 'https://undated-a.example.com/' },
              { type: 'url', name: 'Undated B', url: 'https://undated-b.example.com/' },
              { type: 'url', name: 'Old Chrome 1', url: 'https://old-1.example.com/', date_added: String(toChromeMicros(tOld)) },
              { type: 'url', name: 'Old Chrome 2', url: 'https://old-2.example.com/', date_added: String(toChromeMicros(tOld + 1000)) },
              { type: 'url', name: 'Fresh Chrome', url: 'https://fresh-chrome.example.com/', date_added: String(toChromeMicros(tFreshBm)) },
            ],
          },
        },
      }));

      const chromeProfile = {
        id: 'chrome:r7',
        browser: 'Chrome',
        family: 'chromium' as const,
        profile: 'Default',
        historyDbPath: chromeHistPath,
        bookmarksPath: chromeBmPath,
      };

      // Full sync with tight limit=3: fresh bookmark + 2 recent visits MUST win; undated bookmarks MUST NOT evict them!
      const chromeFullTight = readBrowserProfileEntries(chromeProfile, { limit: 3 });
      expect(chromeFullTight.map((e) => e.url)).toEqual([
        'https://fresh-chrome.example.com/',
        'https://recent-two.example.com/',
        'https://recent-one.example.com/',
      ]);

      // Full sync with larger limit includes undated bookmarks cleanly at tail with lastVisitAt === 0
      const chromeFullAll = readBrowserProfileEntries(chromeProfile, { limit: 10 });
      const undatedChrome = chromeFullAll.filter((e) => e.url.includes('undated-'));
      expect(undatedChrome).toHaveLength(2);
      expect(undatedChrome.every((e) => e.lastVisitAt === 0)).toBe(true);

      // Incremental sync (sinceMs=cutoff, limit=1 on bookmarks-only): old + undated bookmarks MUST NOT consume limit slot!
      const chromeInc = readBrowserProfileEntries(
        { ...chromeProfile, historyDbPath: undefined },
        { limit: 1, sinceMs: cutoff },
      );
      expect(chromeInc).toHaveLength(1);
      expect(chromeInc[0]!.url).toBe('https://fresh-chrome.example.com/');

      // 2. Safari History.db + Bookmarks.plist (undated + old + fresh numeric + fresh ISO date)
      const safariHistPath = join(dir, 'History.db');
      const sdb = new Database(safariHistPath);
      sdb.exec(`
        CREATE TABLE history_items (id INTEGER PRIMARY KEY, url TEXT, visit_count INTEGER);
        CREATE TABLE history_visits (id INTEGER PRIMARY KEY, history_item INTEGER, title TEXT, visit_time REAL);
      `);
      sdb.query('INSERT INTO history_items (id, url, visit_count) VALUES (1, ?, 2)').run('https://safari-recent-1.example.com/');
      sdb.query('INSERT INTO history_visits (history_item, title, visit_time) VALUES (1, ?, ?)').run('Safari Recent 1', toSafariCocoa(tRecent1));
      sdb.query('INSERT INTO history_items (id, url, visit_count) VALUES (2, ?, 2)').run('https://safari-recent-2.example.com/');
      sdb.query('INSERT INTO history_visits (history_item, title, visit_time) VALUES (2, ?, ?)').run('Safari Recent 2', toSafariCocoa(tRecent2));
      sdb.close();

      const safariBmPath = join(dir, 'Bookmarks.plist');
      writeFileSync(safariBmPath, `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>Children</key>
  <array>
    <dict>
      <key>WebBookmarkType</key><string>WebBookmarkTypeLeaf</string>
      <key>URLString</key><string>https://safari-undated-1.example.com/</string>
      <key>URIDictionary</key><dict><key>title</key><string>Safari Undated 1</string></dict>
    </dict>
    <dict>
      <key>WebBookmarkType</key><string>WebBookmarkTypeLeaf</string>
      <key>URLString</key><string>https://safari-undated-2.example.com/</string>
      <key>URIDictionary</key><dict><key>title</key><string>Safari Undated 2</string></dict>
    </dict>
    <dict>
      <key>WebBookmarkType</key><string>WebBookmarkTypeLeaf</string>
      <key>URLString</key><string>https://safari-old.example.com/</string>
      <key>URIDictionary</key><dict><key>title</key><string>Safari Old</string></dict>
      <key>WebBookmarkDateAdded</key><real>${toSafariCocoa(tOld)}</real>
    </dict>
    <dict>
      <key>WebBookmarkType</key><string>WebBookmarkTypeLeaf</string>
      <key>URLString</key><string>https://safari-fresh-real.example.com/</string>
      <key>URIDictionary</key><dict><key>title</key><string>Safari Fresh Real</string></dict>
      <key>WebBookmarkDateAdded</key><real>${toSafariCocoa(tFreshBm)}</real>
    </dict>
    <dict>
      <key>WebBookmarkType</key><string>WebBookmarkTypeLeaf</string>
      <key>URLString</key><string>https://safari-fresh-iso.example.com/</string>
      <key>URIDictionary</key><dict><key>title</key><string>Safari Fresh ISO</string></dict>
      <key>WebBookmarkDateAdded</key><date>${new Date(tFreshBm + 5000).toISOString()}</date>
    </dict>
  </array>
</dict>
</plist>`);

      const safariProfile = {
        id: 'safari:r7',
        browser: 'Safari',
        family: 'safari' as const,
        profile: 'Default',
        historyDbPath: safariHistPath,
        bookmarksPath: safariBmPath,
      };

      // Full sync with tight limit=4: fresh bookmarks + recent visits MUST win over undated bookmarks
      const safariFullTight = readBrowserProfileEntries(safariProfile, { limit: 4 });
      expect(safariFullTight.map((e) => e.url)).toEqual([
        'https://safari-fresh-iso.example.com/',
        'https://safari-fresh-real.example.com/',
        'https://safari-recent-2.example.com/',
        'https://safari-recent-1.example.com/',
      ]);

      // Full sync includes undated Safari bookmarks with lastVisitAt === 0
      const safariFullAll = readBrowserProfileEntries(safariProfile, { limit: 10 });
      const undatedSafari = safariFullAll.filter((e) => e.url.includes('safari-undated-'));
      expect(undatedSafari).toHaveLength(2);
      expect(undatedSafari.every((e) => e.lastVisitAt === 0)).toBe(true);

      // Incremental sync (sinceMs=cutoff, limit=2 on bookmarks-only): old + undated bookmarks do NOT consume limit slots
      const safariInc = readBrowserProfileEntries(
        { ...safariProfile, historyDbPath: undefined },
        { limit: 2, sinceMs: cutoff },
      );
      expect(safariInc.map((e) => e.url)).toEqual([
        'https://safari-fresh-iso.example.com/',
        'https://safari-fresh-real.example.com/',
      ]);

      // 3. Firefox moz_bookmarks aligns undated (0) exclusion on incremental sinceMs syncs
      const ffPath = join(dir, 'places.sqlite');
      const ffDb = new Database(ffPath);
      ffDb.exec(`
        CREATE TABLE moz_places (id INTEGER PRIMARY KEY, url TEXT, title TEXT, visit_count INTEGER, last_visit_date INTEGER, hidden INTEGER DEFAULT 0);
        CREATE TABLE moz_bookmarks (id INTEGER PRIMARY KEY, type INTEGER, fk INTEGER, title TEXT, dateAdded INTEGER);
      `);
      ffDb.query('INSERT INTO moz_places (id, url, title, visit_count, last_visit_date, hidden) VALUES (1, ?, ?, 0, NULL, 0)').run('https://ff-undated.example.com/', 'FF Undated');
      ffDb.query('INSERT INTO moz_places (id, url, title, visit_count, last_visit_date, hidden) VALUES (2, ?, ?, 0, NULL, 0)').run('https://ff-old.example.com/', 'FF Old');
      ffDb.query('INSERT INTO moz_places (id, url, title, visit_count, last_visit_date, hidden) VALUES (3, ?, ?, 0, NULL, 0)').run('https://ff-fresh.example.com/', 'FF Fresh');
      ffDb.query('INSERT INTO moz_bookmarks (id, type, fk, title, dateAdded) VALUES (1, 1, 1, ?, NULL)').run('FF Undated');
      ffDb.query('INSERT INTO moz_bookmarks (id, type, fk, title, dateAdded) VALUES (2, 1, 2, ?, ?)').run('FF Old', tOld * 1000);
      ffDb.query('INSERT INTO moz_bookmarks (id, type, fk, title, dateAdded) VALUES (3, 1, 3, ?, ?)').run('FF Fresh', tFreshBm * 1000);
      ffDb.close();

      const ffProfile = {
        id: 'firefox:r7',
        browser: 'Firefox',
        family: 'firefox' as const,
        profile: 'default',
        historyDbPath: ffPath,
      };
      const ffFull = readBrowserProfileEntries(ffProfile, { limit: 10 });
      expect(ffFull.find((e) => e.url === 'https://ff-undated.example.com/')?.lastVisitAt).toBe(0);
      const ffInc = readBrowserProfileEntries(ffProfile, { limit: 10, sinceMs: cutoff });
      expect(ffInc.map((e) => e.url)).toEqual(['https://ff-fresh.example.com/']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Round-8 audit regressions: knowledge_work_plan_commit enforces non-owner project space isolation, and resolveAlias/rank/turn-injection record actions with signals', async () => {
    const db = new Database(':memory:');
    try {
      let storeRef: KnowledgeGraphStore | null = null;
      const tools = new Map<
        string,
        (input: unknown, ctx: { readonly cwd: string; readonly workspaceRoot: string; readonly sessionId: string }) => Promise<{ output: string; isError?: boolean; detail?: string }>
      >();
      const rpcs = new Map<string, (input: unknown) => Promise<unknown>>();

      const nonOwnerSessions = new Set(['sess_ext_no_proj', 'sess_ext_proj_a']);
      const projectBySession = new Map<string, string>([
        ['sess_ext_proj_a', 'proj-a'],
        ['sess_owner', 'proj-a'],
      ]);

      const recordedActions: Array<{ decisionId: string; action: string }> = [];
      const seenSignals: Array<AbortSignal | undefined> = [];
      let callSeq = 0;
      const stubPort: JudgmentPort = {
        model: 'stub-r8-kb',
        recorder: {
          recordReadings: () => {},
          recordAction: (decisionId, action) => {
            recordedActions.push({ decisionId, action });
          },
          recordTruth: () => {},
        },
        ask: async <const Q extends Questions>(req: {
          readonly state: unknown;
          readonly questions: Q;
          readonly signal?: AbortSignal | undefined;
        }): Promise<JudgmentResult<Q>> => {
          callSeq += 1;
          seenSignals.push(req.signal);
          const answers: Record<string, unknown> = {};
          for (const [key, q] of Object.entries(req.questions)) {
            if (q.type === 'noul') {
              answers[key] = { type: 'noul', noul: 0.99 };
            } else if (q.type === 'choice') {
              const labels = Object.keys(q.criteria);
              const pick = labels.includes('both') ? 'both' : labels[0]!;
              const probs: Record<string, number> = {};
              for (const l of labels) probs[l] = l === pick ? 1 : 0;
              answers[key] = { type: 'choice', choice: pick, confidence: 1, probabilities: probs };
            } else if (q.type === 'score') {
              const maxScore = q.criteria.length - 1;
              const legend: Record<string, unknown> = {};
              const probs: Record<string, number> = {};
              q.criteria.forEach((desc, idx) => {
                legend[String(idx)] = desc;
                probs[String(idx)] = idx === maxScore ? 1 : 0;
              });
              answers[key] = { type: 'score', score: maxScore, confidence: 1, legend, probabilities: probs };
            }
          }
          return {
            requestedModel: 'stub-r8-kb',
            model: 'stub-r8-kb',
            answers: answers as JudgmentResult<Q>['answers'],
            usage: { inputTokens: 8, outputTokens: 2 },
            latencyMs: 1,
            requestId: `req_r8_kb_${callSeq}`,
            decisionId: `dec_r8_kb_${callSeq}`,
          };
        },
      };

      const mod = createKnowledgeModule(db, {
        onReady: (s) => { storeRef = s; },
        isNonOwnerSession: (sid) => nonOwnerSessions.has(sid),
        getSessionProjectId: (sid) => projectBySession.get(sid),
        judgmentPort: () => stubPort,
      });
      mod.setup({
        registerRpc: (def) => { rpcs.set(def.method, def.handler as (input: unknown) => Promise<unknown>); },
        registerTool: (t) => { tools.set(t.name, (input, ctx) => t.execute(input, ctx)); },
        publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      });

      const store = storeRef!;
      const commitTool = tools.get('knowledge_work_plan_commit')!;

      // 1. Non-owner without projectId MUST fail closed
      const noProjRes = await commitTool(
        {
          spaceId: 'project:proj-a',
          workPlanId: 'wp_1',
          upserts: [{ taskId: 't1', status: 'open', task: { title: 'Unauthorized' } }],
        },
        { cwd: '.', workspaceRoot: '.', sessionId: 'sess_ext_no_proj' },
      );
      expect(noProjRes.isError).toBe(true);
      expect(store.listWorkPlanTasks('project:proj-a', 'wp_1')).toHaveLength(0);

      // 2. Non-owner scoped to proj-a attempting to commit to default / global / project:proj-b MUST fail closed
      for (const forbiddenSpace of ['default', 'global', 'project:proj-b']) {
        const denied = await commitTool(
          {
            spaceId: forbiddenSpace,
            workPlanId: 'wp_1',
            upserts: [{ taskId: 't_bad', status: 'open', task: { title: 'Cross-space write' } }],
          },
          { cwd: '.', workspaceRoot: '.', sessionId: 'sess_ext_proj_a' },
        );
        expect(denied.isError).toBe(true);
        expect(store.listWorkPlanTasks(forbiddenSpace, 'wp_1')).toHaveLength(0);
      }

      // 3. Non-owner scoped to proj-a committing to project:proj-a succeeds
      const allowedExt = await commitTool(
        {
          spaceId: 'project:proj-a',
          workPlanId: 'wp_1',
          upserts: [{ taskId: 't_ok', status: 'open', task: { title: 'Scoped task' } }],
        },
        { cwd: '.', workspaceRoot: '.', sessionId: 'sess_ext_proj_a' },
      );
      expect(allowedExt.isError).toBeUndefined();
      expect(store.listWorkPlanTasks('project:proj-a', 'wp_1')).toHaveLength(1);

      // 4. Owner session can commit to arbitrary spaces
      const ownerOk = await commitTool(
        {
          spaceId: 'default',
          workPlanId: 'wp_owner',
          upserts: [{ taskId: 't_owner', status: 'open', task: { title: 'Owner task' } }],
        },
        { cwd: '.', workspaceRoot: '.', sessionId: 'sess_owner' },
      );
      expect(ownerOk.isError).toBeUndefined();
      expect(store.listWorkPlanTasks('default', 'wp_owner')).toHaveLength(1);

      // 5. resolveAlias, knowledge.rank, and buildTurnKnowledgeInjection record actions and pass AbortSignal
      store.upsertNode({
        space: 'default',
        slug: 'atlas-gateway',
        title: 'Atlas Gateway Service',
        body: 'Primary routing proxy for outbound traffic.',
      });
      const aliasRes = await store.resolveAlias({
        name: 'AGW proxy',
        context: 'outbound traffic routing',
        space: 'default',
        judgmentPort: stubPort,
      });
      expect(aliasRes.resolved).toBe(true);
      expect(recordedActions.some((a) => a.action === 'knowledge:alias:match')).toBe(true);

      await rpcs.get('knowledge.rank')!({
        query: 'routing proxy',
        candidates: ['Atlas Gateway Service: routing proxy'],
        limit: 4,
      });
      expect(recordedActions.some((a) => a.action.startsWith('knowledge:rank:relevance:'))).toBe(true);

      await buildTurnKnowledgeInjection({
        sessionId: 'sess_owner',
        query: 'Atlas Gateway routing proxy',
        knowledgeStore: store,
        judgmentPort: stubPort,
      });
      expect(recordedActions.some((a) => a.action.startsWith('turn-injection:scope:'))).toBe(true);
      expect(recordedActions.some((a) => a.action.startsWith('turn-injection:rank:'))).toBe(true);
      expect(seenSignals.length).toBeGreaterThanOrEqual(4);
      expect(seenSignals.every((s) => s instanceof AbortSignal)).toBe(true);

      mod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('regression: browser-history openSync uses O_NONBLOCK so FIFO traps at Bookmarks, History, and -wal sidecars never hang', () => {
    const mkfifoPath = Bun.which('mkfifo');
    if (!mkfifoPath) return;

    const dir = mkdtempSync(join(tmpdir(), 'gv-kb-fifo-'));
    try {
      const fifoBookmarks = join(dir, 'Bookmarks');
      const fifoHistory = join(dir, 'History');
      expect(Bun.spawnSync([mkfifoPath, fifoBookmarks]).exitCode).toBe(0);
      expect(Bun.spawnSync([mkfifoPath, fifoHistory]).exitCode).toBe(0);

      // 1. Direct FIFO at History and Bookmarks must fail fast (non-regular file) and never block the event loop
      expect(() => withLockedSqliteCopy(fifoHistory, () => 'unreachable')).toThrow(/non-regular file/i);
      const entries = readBrowserProfileEntries({
        id: 'chrome:fifo',
        browser: 'Chrome',
        family: 'chromium',
        profile: 'Default',
        historyDbPath: fifoHistory,
        bookmarksPath: fifoBookmarks,
      });
      expect(entries).toEqual([]);

      // 2. Real SQLite DB with a FIFO at its `-wal` sidecar must skip the FIFO sidecar cleanly without hanging
      const realDbPath = join(dir, 'RealHistory');
      const seeded = new Database(realDbPath);
      try {
        seeded.exec('CREATE TABLE urls (url TEXT, title TEXT, visit_count INTEGER, last_visit_time INTEGER)');
        seeded.query('INSERT INTO urls VALUES (?, ?, ?, ?)').run(
          'https://docs.example.com/nonblock',
          'Non-blocking read',
          3,
          (Date.now() + 11_644_473_600_000) * 1000,
        );
      } finally {
        seeded.close();
      }
      expect(Bun.spawnSync([mkfifoPath, `${realDbPath}-wal`]).exitCode).toBe(0);

      const loaded = readBrowserProfileEntries({
        id: 'chrome:real-with-fifo-wal',
        browser: 'Chrome',
        family: 'chromium',
        profile: 'Default',
        historyDbPath: realDbPath,
      });
      expect(loaded).toHaveLength(1);
      expect(loaded[0]!.url).toBe('https://docs.example.com/nonblock');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('regressions: redactLocalText runs BEFORE slicing on turn-injection, resolveAlias, and knowledge.rank judgmentPort payloads', async () => {
    const db = new Database(':memory:');
    try {
      const capturedStates: unknown[] = [];
      let callSeq = 0;
      const stubPort: JudgmentPort = {
        model: 'stub-r5-redact',
        recorder: {
          recordReadings: () => {},
          recordAction: () => {},
          recordTruth: () => {},
        },
        ask: async <const Q extends Questions>(req: {
          readonly state: unknown;
          readonly questions: Q;
        }): Promise<JudgmentResult<Q>> => {
          callSeq += 1;
          capturedStates.push(req.state);
          const answers: Record<string, unknown> = {};
          for (const [key, q] of Object.entries(req.questions)) {
            if (q.type === 'noul') {
              answers[key] = { type: 'noul', noul: 0.92 };
            } else if (q.type === 'choice') {
              const labels = Object.keys(q.criteria);
              const pick = labels.includes('both') ? 'both' : labels[0]!;
              const probs: Record<string, number> = {};
              for (const l of labels) probs[l] = l === pick ? 0.95 : 0.05 / Math.max(1, labels.length - 1);
              answers[key] = { type: 'choice', choice: pick, confidence: 0.95, probabilities: probs };
            } else if (q.type === 'score') {
              const maxScore = q.criteria.length - 1;
              const legend: Record<string, unknown> = {};
              const probs: Record<string, number> = {};
              q.criteria.forEach((desc, idx) => {
                legend[String(idx)] = desc;
                probs[String(idx)] = idx === maxScore ? 1 : 0;
              });
              answers[key] = { type: 'score', score: maxScore, confidence: 1, legend, probabilities: probs };
            }
          }
          return {
            requestedModel: 'stub-r5-redact',
            model: 'stub-r5-redact',
            answers: answers as JudgmentResult<Q>['answers'],
            usage: { inputTokens: 10, outputTokens: 2 },
            latencyMs: 1,
            requestId: `req_r5_kb_${callSeq}`,
            decisionId: `dec_r5_kb_${callSeq}`,
          };
        },
      };

      let storeRef: KnowledgeGraphStore | null = null;
      const rpcs = new Map<string, (input: unknown) => Promise<unknown>>();
      const mod = createKnowledgeModule(db, {
        onReady: (s) => { storeRef = s; },
        judgmentPort: () => stubPort,
      });
      mod.setup({
        registerRpc: (def) => { rpcs.set(def.method, def.handler as (input: unknown) => Promise<unknown>); },
        publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      });
      const store = storeRef!;

      // Dynamically assembled synthetic secrets so zero credential literals exist in source
      const syntheticPat = ['ghp', '_', 'B'.repeat(36)].join('');
      const syntheticJwt = [
        'eyJhbGciOiJIUzI1NiJ9',
        'eyJzdWIiOiIxMjM0NTY3ODkwIn0',
        'C'.repeat(43),
      ].join('.');
      const patPrefix = syntheticPat.slice(0, 10);
      const jwtPrefix = syntheticJwt.slice(0, 20);

      // Seed a knowledge node then overwrite raw DB columns to simulate legacy/unredacted rows
      // with secrets crossing slice boundaries 260, 360, and 400.
      const node = store.upsertNode({
        space: 'default',
        slug: 'boundary-vault',
        title: 'Boundary Vault Service',
        body: 'Initial body for boundary vault search.',
      });
      const rawNodeTitle = `Boundary Vault ${syntheticPat}`;
      const rawNodeBody = [
        'boundary vault ',
        'k'.repeat(234),
        ' ',
        syntheticJwt, // starts at 250, crosses offset 260 (entityAliasBattery)
        ' ',
        'm'.repeat(9),
        ' ',
        syntheticPat, // starts at ~351, crosses offset 360 (turn-injection contentRankBattery)
        ' ',
        syntheticJwt, // starts at ~392, crosses offset 400 (knowledge.rank)
        ' trailing context',
      ].join('');
      db.query('UPDATE mod_knowledge_nodes SET title = ?, body = ? WHERE id = ?').run(rawNodeTitle, rawNodeBody, node.id);

      // 1. buildTurnKnowledgeInjection: query spans offsets 600 & 800; searchMemories returns unredacted memory spanning offset 360
      const boundaryQuery = [
        'boundary vault ',
        'x'.repeat(574),
        ' ',
        syntheticPat, // starts at 590, crosses offset 600 (contentRankBattery)
        ' ',
        'y'.repeat(159),
        ' ',
        syntheticJwt, // starts at 791, crosses offset 800 (scopeSelectionBattery)
      ].join('');
      const memBodyCrossing360 = `${'z'.repeat(349)} ${syntheticJwt} tail`;

      await buildTurnKnowledgeInjection({
        sessionId: 'sess_r5',
        query: boundaryQuery,
        knowledgeStore: store,
        judgmentPort: stubPort,
        searchMemories: async () => [
          {
            score: 0.95,
            record: {
              id: 'mem_r5_injected',
              scope: 'global',
              cls: 'fact',
              title: `Injected Secret ${syntheticPat}`,
              content: memBodyCrossing360,
              confidence: 95,
              reviewState: 'fresh',
              updatedAt: Date.now(),
            },
          },
        ],
      });
      expect(capturedStates.length).toBeGreaterThanOrEqual(3); // scope + memory cand + knowledge cand
      const turnPayload = JSON.stringify(capturedStates);
      expect(turnPayload).not.toContain(syntheticPat);
      expect(turnPayload).not.toContain(patPrefix);
      expect(turnPayload).not.toContain(syntheticJwt);
      expect(turnPayload).not.toContain(jwtPrefix);
      expect(turnPayload).toContain('[REDACTED');

      // 2. resolveAlias: entityB title and body crossing offset 260 are redacted before slicing
      capturedStates.length = 0;
      const aliasRes = await store.resolveAlias({
        name: 'BV alias',
        context: 'alias lookup',
        space: 'default',
        judgmentPort: stubPort,
      });
      expect(aliasRes.resolved).toBe(true);
      expect(capturedStates.length).toBeGreaterThan(0);
      const aliasPayload = JSON.stringify(capturedStates);
      expect(aliasPayload).not.toContain(syntheticPat);
      expect(aliasPayload).not.toContain(patPrefix);
      expect(aliasPayload).not.toContain(syntheticJwt);
      expect(aliasPayload).not.toContain(jwtPrefix);
      expect(aliasPayload).toContain('[REDACTED');

      // 3. knowledge.rank RPC on store nodes: body crossing offset 400 is redacted before slicing
      capturedStates.length = 0;
      await rpcs.get('knowledge.rank')!({
        query: 'boundary vault',
        space: 'default',
        limit: 4,
      });
      expect(capturedStates.length).toBeGreaterThanOrEqual(2);
      const rankPayload = JSON.stringify(capturedStates);
      expect(rankPayload).not.toContain(syntheticPat);
      expect(rankPayload).not.toContain(patPrefix);
      expect(rankPayload).not.toContain(syntheticJwt);
      expect(rankPayload).not.toContain(jwtPrefix);
      expect(rankPayload).toContain('[REDACTED');

      mod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('regression: buildTurnKnowledgeInjection and buildPacket redact titles & bodies BEFORE slicing at 420 and 1200 chars', async () => {
    const db = new Database(':memory:');
    try {
      const store = new KnowledgeGraphStore(db);
      const syntheticPat = ['ghp', '_', 'K'.repeat(36)].join('');
      const patPrefix = syntheticPat.slice(0, 10);
      const syntheticJwt = [
        ['eyJ', 'hbGciOiJIUzI1NiJ9'].join(''),
        ['eyJ', 'zdWIiOiJydDdfazEifQ'].join(''),
        ['sig', 'NaturePayloadR7Token'].join(''),
      ].join('.');
      const jwtPrefix = syntheticJwt.slice(0, 20);

      // Seed node then overwrite raw DB row to simulate legacy/unredacted record with secrets crossing 420 and 1200 boundaries
      const node = store.upsertNode({
        space: 'default',
        slug: 'r7-boundary-doc',
        title: 'R7 Boundary Knowledge',
        body: 'r7 boundary knowledge initial body',
      });
      const rawTitle = `R7 Boundary Knowledge ${syntheticPat}`;
      const bodyCross420 = `r7 boundary knowledge ${'a'.repeat(373)} ${syntheticPat} tail-after-420`;
      // Pad out to char ~1190 so syntheticJwt crosses offset 1200
      const padTo1190 = 'b'.repeat(Math.max(10, 1190 - bodyCross420.length));
      const rawBody = `${bodyCross420}${padTo1190} ${syntheticJwt} tail-after-1200`;
      db.query('UPDATE mod_knowledge_nodes SET title = ?, body = ? WHERE id = ?').run(rawTitle, rawBody, node.id);

      // 1. buildTurnKnowledgeInjection (without judgmentPort) redacts title and body BEFORE 420-char excerpt slice
      const memBodyCross420 = `r7 boundary memory ${'m'.repeat(384)} ${syntheticJwt} tail`;
      const injected = await buildTurnKnowledgeInjection({
        sessionId: 'sess_r7_inject',
        query: 'r7 boundary knowledge',
        knowledgeStore: store,
        searchMemories: async () => [
          {
            score: 0.95,
            record: {
              id: 'mem_r7_420',
              scope: 'global',
              cls: 'fact',
              title: `Memory Secret ${syntheticPat}`,
              content: memBodyCross420,
              confidence: 95,
              reviewState: 'fresh',
              updatedAt: Date.now(),
            },
          },
        ],
      });
      expect(injected.record.injectedIds).toContain(node.id);
      expect(injected.record.injectedIds).toContain('mem_r7_420');
      expect(injected.promptBlock).toContain('[REDACTED_GITHUB_TOKEN]');
      expect(injected.promptBlock).toContain('[REDACTED_JWT]');
      expect(injected.promptBlock).not.toContain(syntheticPat);
      expect(injected.promptBlock).not.toContain(patPrefix);
      expect(injected.promptBlock).not.toContain(syntheticJwt);
      expect(injected.promptBlock).not.toContain(jwtPrefix);

      // 2. buildPacket redacts title and body BEFORE 1200-char snippet slice
      const packet = store.buildPacket({ task: 'r7 boundary knowledge', space: 'default', budgetTokens: 2_000 });
      expect(packet.items).toHaveLength(1);
      const item = packet.items[0]!;
      expect(item.title).toContain('[REDACTED_GITHUB_TOKEN]');
      expect(item.title).not.toContain(syntheticPat);
      expect(item.title).not.toContain(patPrefix);
      expect(item.snippet).toContain('[REDACTED_GITHUB_TOKEN]');
      expect(item.snippet).toContain('[REDACTED_JWT]');
      expect(item.snippet).not.toContain(syntheticPat);
      expect(item.snippet).not.toContain(patPrefix);
      expect(item.snippet).not.toContain(syntheticJwt);
      expect(item.snippet).not.toContain(jwtPrefix);
      expect(item.snippet.length).toBeLessThanOrEqual(1200);
    } finally {
      db.close();
    }
  });

  test('regression: indexNodes & hybridSearch pin embedding provider and space across async embedBatch', async () => {
    const db = new Database(':memory:');
    try {
      const makeUnitVec = (axis: number, dims = 384): number[] => {
        const v = new Array<number>(dims).fill(0);
        v[axis] = 1;
        return v;
      };

      // 1. indexNodes racing setEmbeddingProvider must NOT poison mod_knowledge_vectors or vec0 with stale-space embeddings
      let enteredResolve!: () => void;
      const enteredA = new Promise<void>((r) => { enteredResolve = r; });
      let releaseA!: () => void;
      const gateA = new Promise<void>((r) => { releaseA = r; });

      const gatedProviderA: EmbeddingProvider = {
        id: 'r8-prov-a',
        model: 'r8-model-a',
        dimensions: 384,
        semanticRetrievalAvailable: true,
        embedBatch: async (texts) => {
          enteredResolve();
          await gateA;
          return texts.map(() => makeUnitVec(0));
        },
      };
      const providerB: EmbeddingProvider = {
        id: 'r8-prov-b',
        model: 'r8-model-b',
        dimensions: 384,
        semanticRetrievalAvailable: true,
        embedBatch: async (texts) => texts.map((t) => (t.includes('query-r8-race') ? makeUnitVec(1) : makeUnitVec(0))),
      };

      const store = new KnowledgeGraphStore(db, { embeddingProvider: gatedProviderA });
      const n1 = store.upsertNode({
        space: 'default',
        slug: 'r8-race-node',
        title: 'Quantum Lattice',
        body: 'Completely distinct document content for race testing.',
      });

      const indexPromise = store.indexNodes([n1]);
      await enteredA;
      // Concurrently switch provider before gatedProviderA resolves
      store.setEmbeddingProvider(providerB);
      releaseA();
      const indexedCount = await indexPromise;

      expect(indexedCount).toBe(0);
      expect(store.vectorStats().indexedCount).toBe(0);
      expect(store.vectorStats().spaceId).toContain('r8-prov-b');
      const vecRows = db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM mod_knowledge_vectors').get()!.c;
      expect(vecRows).toBe(0);
      if (store.vectorStats().backend === 'sqlite-vec') {
        const vec0Rows = db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM mod_knowledge_vec0').get()!.c;
        expect(vec0Rows).toBe(0);
      }

      // 2. hybridSearch racing setEmbeddingProvider (single switch A -> B):
      //    providerA returns [1,0,...] for query (would falsely match B's stored [1,0,...] with sim 1.0!),
      //    while providerB returns orthogonal [0,1,...] for query. Re-embed must yield 0 semantic hits!
      let queryEnteredResolve!: () => void;
      const queryEntered = new Promise<void>((r) => { queryEnteredResolve = r; });
      let releaseQueryA!: () => void;
      const gateQueryA = new Promise<void>((r) => { releaseQueryA = r; });

      const queryProviderA: EmbeddingProvider = {
        id: 'r8-qprov-a',
        model: 'r8-qmodel-a',
        dimensions: 384,
        semanticRetrievalAvailable: true,
        embedBatch: async (texts) => {
          if (texts.length === 1 && texts[0] === 'query-r8-race') {
            queryEnteredResolve();
            await gateQueryA;
          }
          return texts.map(() => makeUnitVec(0));
        },
      };
      store.setEmbeddingProvider(queryProviderA);
      // Pre-index n1 under queryProviderA so hybridSearch's reindexStale is a no-op before query embed
      expect(await store.indexNodes([n1])).toBe(1);

      const searchPromise = store.hybridSearch('query-r8-race', { mode: 'semantic', limit: 5 });
      await queryEntered;
      // Switch to providerB and index n1 under providerB with vector [1,0,...]
      store.setEmbeddingProvider(providerB);
      expect(await store.indexNodes([n1])).toBe(1);
      // Release stale queryProviderA vector [1,0,...]
      releaseQueryA();

      const hitsSingleSwitch = await searchPromise;
      expect(hitsSingleSwitch).toEqual([]);

      // 3. hybridSearch racing double switch (A -> B -> C): skips vector scoring cleanly without cross-space match
      let enterA2!: () => void;
      const enteredA2 = new Promise<void>((r) => { enterA2 = r; });
      let relA2!: () => void;
      const gateA2 = new Promise<void>((r) => { relA2 = r; });

      let enterB2!: () => void;
      const enteredB2 = new Promise<void>((r) => { enterB2 = r; });
      let relB2!: () => void;
      const gateB2 = new Promise<void>((r) => { relB2 = r; });

      const provA2: EmbeddingProvider = {
        id: 'r8-2a',
        model: 'm',
        dimensions: 384,
        semanticRetrievalAvailable: true,
        embedBatch: async (texts) => {
          if (texts.length === 1 && texts[0] === 'double-switch-q') {
            enterA2();
            await gateA2;
          }
          return texts.map(() => makeUnitVec(0));
        },
      };
      const provB2: EmbeddingProvider = {
        id: 'r8-2b',
        model: 'm',
        dimensions: 384,
        semanticRetrievalAvailable: true,
        embedBatch: async (texts) => {
          enterB2();
          await gateB2;
          return texts.map(() => makeUnitVec(0));
        },
      };
      const provC2: EmbeddingProvider = {
        id: 'r8-2c',
        model: 'm',
        dimensions: 384,
        semanticRetrievalAvailable: true,
        embedBatch: async (texts) => texts.map(() => makeUnitVec(0)),
      };

      store.setEmbeddingProvider(provA2);
      expect(await store.indexNodes([n1])).toBe(1);

      const doubleSearchP = store.hybridSearch('double-switch-q', { mode: 'semantic', limit: 5 });
      await enteredA2;
      store.setEmbeddingProvider(provB2);
      relA2();
      await enteredB2;
      store.setEmbeddingProvider(provC2);
      expect(await store.indexNodes([n1])).toBe(1);
      relB2();

      const hitsDoubleSwitch = await doubleSearchP;
      expect(hitsDoubleSwitch).toEqual([]);
    } finally {
      db.close();
    }
  });

  test('regression: parseBplist00 bounds self-referencing cycles and rejects invalid intMarker / 0x1f exponents', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r8-bplist-'));
    try {
      const buildBplist = (objects: readonly Buffer[], topObject = 0): Buffer => {
        const header = Buffer.from('bplist00', 'ascii');
        const offsetSize = 2;
        const objectRefSize = 1;
        const offsetTable = Buffer.alloc(objects.length * offsetSize);
        let cursor = header.length;
        for (let i = 0; i < objects.length; i += 1) {
          offsetTable.writeUInt16BE(cursor, i * offsetSize);
          cursor += objects[i]!.length;
        }
        const trailer = Buffer.alloc(32);
        trailer[6] = offsetSize;
        trailer[7] = objectRefSize;
        trailer.writeBigUInt64BE(BigInt(objects.length), 8);
        trailer.writeBigUInt64BE(BigInt(topObject), 16);
        trailer.writeBigUInt64BE(BigInt(cursor), 24);
        return Buffer.concat([header, ...objects, offsetTable, trailer]);
      };

      // 1. Self-referencing array (0xaf + int16 len=512, every element pointing to obj 0)
      const arrayCount = 512;
      const selfArray = Buffer.alloc(4 + arrayCount);
      selfArray[0] = 0xaf;
      selfArray[1] = 0x11; // 2-byte uint length
      selfArray.writeUInt16BE(arrayCount, 2);
      selfArray.fill(0, 4); // every ref points to object 0 (self)
      const selfArrayPath = join(dir, 'self-array.plist');
      writeFileSync(selfArrayPath, buildBplist([selfArray], 0));

      const t0 = performance.now();
      const selfArrayEntries = readBrowserProfileEntries({
        id: 'safari:r8-self-array',
        browser: 'Safari',
        family: 'safari',
        profile: 'default',
        bookmarksPath: selfArrayPath,
      });
      const elapsedArrayMs = performance.now() - t0;
      expect(selfArrayEntries).toEqual([]);
      expect(elapsedArrayMs).toBeLessThan(2_000);

      // 2. Self-referencing dict (0xdf + int16 len=256, keys and vals pointing to obj 0)
      const dictCount = 256;
      const selfDict = Buffer.alloc(4 + dictCount * 2);
      selfDict[0] = 0xdf;
      selfDict[1] = 0x11;
      selfDict.writeUInt16BE(dictCount, 2);
      selfDict.fill(0, 4);
      const selfDictPath = join(dir, 'self-dict.plist');
      writeFileSync(selfDictPath, buildBplist([selfDict], 0));

      const t1 = performance.now();
      const selfDictEntries = readBrowserProfileEntries({
        id: 'safari:r8-self-dict',
        browser: 'Safari',
        family: 'safari',
        profile: 'default',
        bookmarksPath: selfDictPath,
      });
      const elapsedDictMs = performance.now() - t1;
      expect(selfDictEntries).toEqual([]);
      expect(elapsedDictMs).toBeLessThan(2_000);

      // 3. Invalid intMarker = 0x1f in readLen (0x5f 0x1f ...) and invalid 0x1f integer (kind 0x10, info 0x0f),
      //    alongside a valid Safari bookmark sibling to confirm fail-safe handling without OOB reads
      const asciiObj = (s: string): Buffer => {
        const bytes = Buffer.from(s, 'ascii');
        if (bytes.length < 15) {
          return Buffer.concat([Buffer.from([0x50 | bytes.length]), bytes]);
        }
        return Buffer.concat([Buffer.from([0x5f, 0x10, bytes.length]), bytes]);
      };
      const objs: Buffer[] = [
        // 0: root dict with 5 entries:
        //    WebBookmarkType -> WebBookmarkTypeLeaf
        //    URLString -> https://safe-r8.example/docs
        //    WebBookmarkDateAdded -> obj 6 (invalid 0x1f integer -> safely returns 0)
        //    BadLenStr -> obj 7 (0x5f 0x1f invalid readLen exponent -> safely returns '')
        //    BadMarkerArr -> obj 8 (0xaf 0x50 non-int length marker -> safely returns [])
        Buffer.from([0xd5, 1, 3, 5, 9, 10, 2, 4, 6, 7, 8]),
        asciiObj('WebBookmarkType'),
        asciiObj('WebBookmarkTypeLeaf'),
        asciiObj('URLString'),
        asciiObj('https://safe-r8.example/docs'),
        asciiObj('WebBookmarkDateAdded'),
        Buffer.from([0x1f, 0x01, 0x02, 0x03]), // kind 0x10, info 0x0f (> 3) -> must return 0 safely
        Buffer.from([0x5f, 0x1f, 0xff, 0xff]), // readLen with intMarker=0x1f (> 3) -> must return { len: 0, start: offsetTableOffset }
        Buffer.from([0xaf, 0x50, 0x01, 0x02]), // readLen with non-int marker 0x50 -> must return { len: 0, start: offsetTableOffset }
        asciiObj('BadLenStr'),
        asciiObj('BadMarkerArr'),
      ];
      const badMarkerPath = join(dir, 'bad-intmarker.plist');
      writeFileSync(badMarkerPath, buildBplist(objs, 0));

      const entries = readBrowserProfileEntries({
        id: 'safari:r8-bad-intmarker',
        browser: 'Safari',
        family: 'safari',
        profile: 'default',
        bookmarksPath: badMarkerPath,
      });
      expect(entries).toHaveLength(1);
      expect(entries[0]!.url).toBe('https://safe-r8.example/docs');
      // obj 6 (0x1f integer) returned 0 -> safariTimestampToUnixMs(0) -> valid bounded timestamp, no crash/OOB
      expect(Number.isFinite(entries[0]!.lastVisitAt)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('regression: parseBplist00 enforces cumulative MAX_BPLIST_STRING_BYTES (32 MiB) on 2-level UTF-16BE DAG without multi-GB allocation', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r9-bplist-'));
    try {
      const buildBplist32 = (objects: readonly Buffer[], topObject = 0): Buffer => {
        const header = Buffer.from('bplist00', 'ascii');
        const offsetSize = 4;
        const objectRefSize = 1;
        const offsetTable = Buffer.alloc(objects.length * offsetSize);
        let cursor = header.length;
        for (let i = 0; i < objects.length; i += 1) {
          offsetTable.writeUInt32BE(cursor, i * offsetSize);
          cursor += objects[i]!.length;
        }
        const trailer = Buffer.alloc(32);
        trailer[6] = offsetSize;
        trailer[7] = objectRefSize;
        trailer.writeBigUInt64BE(BigInt(objects.length), 8);
        trailer.writeBigUInt64BE(BigInt(topObject), 16);
        trailer.writeBigUInt64BE(BigInt(cursor), 24);
        return Buffer.concat([header, ...objects, offsetTable, trailer]);
      };

      const asciiObj = (s: string): Buffer => {
        const bytes = Buffer.from(s, 'ascii');
        if (bytes.length < 15) return Buffer.concat([Buffer.from([0x50 | bytes.length]), bytes]);
        if (bytes.length <= 255) return Buffer.concat([Buffer.from([0x5f, 0x10, bytes.length]), bytes]);
        const hdr = Buffer.alloc(4);
        hdr[0] = 0x5f;
        hdr[1] = 0x11;
        hdr.writeUInt16BE(bytes.length, 2);
        return Buffer.concat([hdr, bytes]);
      };

      const utf16BeObj = (s: string): Buffer => {
        const units = s.length;
        const payload = Buffer.alloc(units * 2);
        for (let i = 0; i < units; i += 1) {
          payload.writeUInt16BE(s.charCodeAt(i), i * 2);
        }
        if (units < 15) return Buffer.concat([Buffer.from([0x60 | units]), payload]);
        if (units <= 255) return Buffer.concat([Buffer.from([0x6f, 0x10, units]), payload]);
        if (units <= 65_535) {
          const hdr = Buffer.alloc(4);
          hdr[0] = 0x6f;
          hdr[1] = 0x11;
          hdr.writeUInt16BE(units, 2);
          return Buffer.concat([hdr, payload]);
        }
        const hdr = Buffer.alloc(6);
        hdr[0] = 0x6f;
        hdr[1] = 0x12;
        hdr.writeUInt32BE(units, 2);
        return Buffer.concat([hdr, payload]);
      };

      const arrayOfRef = (targetIdx: number, count: number): Buffer => {
        const hdr = Buffer.alloc(4);
        hdr[0] = 0xaf;
        hdr[1] = 0x11;
        hdr.writeUInt16BE(count, 2);
        const refs = Buffer.alloc(count, targetIdx);
        return Buffer.concat([hdr, refs]);
      };

      // 1. Positive control: normal Safari bookmark encoded with UTF-16BE URLString and title parses cleanly
      const okObjs: Buffer[] = [
        // 0: root dict { Children: obj 2 }
        Buffer.from([0xd1, 1, 2]),
        asciiObj('Children'),
        // 2: array [ obj 3 ]
        Buffer.from([0xa1, 3]),
        // 3: leaf dict { WebBookmarkType: obj 5, URLString: obj 7, URIDictionary: obj 9 }
        Buffer.from([0xd3, 4, 6, 8, 5, 7, 9]),
        asciiObj('WebBookmarkType'),
        asciiObj('WebBookmarkTypeLeaf'),
        asciiObj('URLString'),
        utf16BeObj('https://utf16-ok.example/guide'),
        asciiObj('URIDictionary'),
        Buffer.from([0xd1, 10, 11]),
        asciiObj('title'),
        utf16BeObj('UTF-16 Safari Bookmark'),
      ];
      const okPath = join(dir, 'utf16-ok.plist');
      writeFileSync(okPath, buildBplist32(okObjs, 0));
      const okEntries = readBrowserProfileEntries({
        id: 'safari:r9-utf16-ok',
        browser: 'Safari',
        family: 'safari',
        profile: 'default',
        bookmarksPath: okPath,
      });
      expect(okEntries).toHaveLength(1);
      expect(okEntries[0]!.url).toBe('https://utf16-ok.example/guide');
      expect(okEntries[0]!.title).toBe('UTF-16 Safari Bookmark');

      // 2. Crafted 2-level DAG bomb:
      //    - obj 4: single 256 KiB UTF-16BE string (131,072 code units = 262,144 bytes)
      //    - obj 3: array of 400 refs to obj 4
      //    - obj 2: array of 400 refs to obj 3  => 160,000 refs = 40 GiB if unbounded (while < 200,000 node cap!)
      //    - After 'Bomb' (4 bytes) + 127 x 262,144 = 33,292,292 bytes, the 128th DAG ref hits the 32 MiB cap.
      //    - 'Pad' (3 bytes) + 131,068 UTF-16BE units (262,136 bytes) brings cumulative bytes to 33,554,431 (1 byte left),
      //      so the trailing 'Children' bookmark cannot decode under the 32 MiB cap (proving the cap actually triggered!).
      const bigUtf16 = utf16BeObj('A'.repeat(131_072));
      const padUtf16 = utf16BeObj('B'.repeat(131_068));
      const level1Arr = arrayOfRef(4, 400);
      const level0Arr = arrayOfRef(3, 400);
      const dagObjs: Buffer[] = [
        // 0: root dict { Bomb: obj 2, Pad: obj 6, Children: obj 8 }
        Buffer.from([0xd3, 1, 5, 7, 2, 6, 8]),
        asciiObj('Bomb'),
        level0Arr,
        level1Arr,
        bigUtf16,
        asciiObj('Pad'),
        padUtf16,
        asciiObj('Children'),
        Buffer.from([0xa1, 9]),
        Buffer.from([0xd2, 10, 12, 11, 13]),
        asciiObj('WebBookmarkType'),
        asciiObj('WebBookmarkTypeLeaf'),
        asciiObj('URLString'),
        utf16BeObj('https://after-budget.example/should-not-decode'),
      ];
      const dagBuf = buildBplist32(dagObjs, 0);
      // Confirm crafted file itself is tiny (~525 KiB, well under 16 MiB file cap)
      expect(dagBuf.length).toBeLessThan(600 * 1024);
      const dagPath = join(dir, 'utf16-dag-bomb.plist');
      writeFileSync(dagPath, dagBuf);

      const t0 = performance.now();
      const dagEntries = readBrowserProfileEntries({
        id: 'safari:r9-utf16-dag',
        browser: 'Safari',
        family: 'safari',
        profile: 'default',
        bookmarksPath: dagPath,
      });
      const elapsedMs = performance.now() - t0;
      // Budget cap triggered at 32 MiB -> trailing bookmark returns undefined -> [] without multi-GB allocation
      expect(dagEntries).toEqual([]);
      expect(elapsedMs).toBeLessThan(2_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('regressions: commitWorkPlanTasks retains newest 200 finished tasks across bounded batches at identical updated_at, enforces batch cap, and same-ms consolidate keeps newest node', () => {
    const db = new Database(':memory:');
    try {
      const store = new KnowledgeGraphStore(db);

      // 1a. Batches exceeding MAX_WORK_PLAN_BATCH_SIZE (100) MUST be refused
      const batchUpserts = Array.from({ length: 205 }, (_, i) => ({
        taskId: `task_${String(i + 1).padStart(3, '0')}`,
        status: 'completed',
        sortOrder: i + 1,
        task: { title: `Finished task ${i + 1}` },
      }));
      expect(() =>
        store.commitWorkPlanTasks({
          spaceId: 'proj-r11',
          workPlanId: 'plan-r11',
          upserts: batchUpserts,
          now: 1_700_000_000_000,
        }),
      ).toThrow(/exceeds maximum batch size/i);

      // 1b. 205 finished tasks committed with identical updated_at across bounded <=100 batches retains task_006..task_205 and deletes task_001..task_005
      const c1 = store.commitWorkPlanTasks({
        spaceId: 'proj-r11',
        workPlanId: 'plan-r11',
        upserts: batchUpserts.slice(0, 100),
        now: 1_700_000_000_000,
      });
      const c2 = store.commitWorkPlanTasks({
        spaceId: 'proj-r11',
        workPlanId: 'plan-r11',
        upserts: batchUpserts.slice(100, 200),
        now: 1_700_000_000_000,
      });
      const c3 = store.commitWorkPlanTasks({
        spaceId: 'proj-r11',
        workPlanId: 'plan-r11',
        upserts: batchUpserts.slice(200),
        now: 1_700_000_000_000,
      });
      expect(c1.upserted + c2.upserted + c3.upserted).toBe(205);
      expect(c1.reclaimed + c2.reclaimed + c3.reclaimed).toBe(5);

      const retained = store.listWorkPlanTasks('proj-r11', 'plan-r11');
      expect(retained).toHaveLength(200);
      expect(retained[0]!.taskId).toBe('task_006');
      expect(retained[retained.length - 1]!.taskId).toBe('task_205');
      const retainedIds = new Set(retained.map((t) => t.taskId));
      for (let i = 1; i <= 5; i += 1) {
        expect(retainedIds.has(`task_${String(i).padStart(3, '0')}`)).toBe(false);
      }
      for (let i = 6; i <= 205; i += 1) {
        expect(retainedIds.has(`task_${String(i).padStart(3, '0')}`)).toBe(true);
      }

      // 2. Same-millisecond consolidate keeps newest node (z-new) and deletes older (a-old)
      const older = store.upsertNode({
        space: 'r11-cons',
        slug: 'a-old',
        title: 'Shared Architecture Note',
        body: 'Old architectural detail',
      });
      const newer = store.upsertNode({
        space: 'r11-cons',
        slug: 'z-new',
        title: 'Shared Architecture Note',
        body: 'New architectural detail',
      });
      db.query('UPDATE mod_knowledge_nodes SET updated_at = ? WHERE id IN (?, ?)').run(
        1_700_000_000_000,
        older.id,
        newer.id,
      );

      const consRes = store.consolidate('r11-cons');
      expect(consRes.merged).toBe(1);
      expect(store.getNode(older.id)).toBeUndefined();
      const survivor = store.getNode(newer.id);
      expect(survivor).toBeDefined();
      expect(survivor!.node.slug).toBe('z-new');
      expect(survivor!.node.body).toContain('New architectural detail');
      expect(survivor!.node.body).toContain('Old architectural detail');
    } finally {
      db.close();
    }
  });

  test('regressions: getNode().edges orders by created_at DESC, rowid DESC and hybridSearch tie-breaks by node.id ASC', async () => {
    const db = new Database(':memory:');
    try {
      const unitProvider: EmbeddingProvider = {
        id: 'kb-r12-tie',
        model: 'tie-384',
        dimensions: 384,
        semanticRetrievalAvailable: true,
        async embedBatch(texts) {
          return texts.map(() => {
            const v = new Array<number>(384).fill(0);
            v[0] = 1;
            return v;
          });
        },
      };
      const store = new KnowledgeGraphStore(db, { embeddingProvider: unitProvider });

      // 1. getNode().edges returns newest edge first on identical created_at
      const nHub = store.upsertNode({ space: 'r12', slug: 'hub', title: 'Hub', body: 'Central hub' });
      const nA = store.upsertNode({ space: 'r12', slug: 'a', title: 'A', body: 'Target A' });
      const nB = store.upsertNode({ space: 'r12', slug: 'b', title: 'B', body: 'Target B' });
      const e1 = store.link(nHub.id, nA.id, 'relates_first');
      const e2 = store.link(nHub.id, nB.id, 'relates_second');
      const sameTs = 1_700_000_000_000;
      db.query('UPDATE mod_knowledge_edges SET created_at = ? WHERE id IN (?, ?)').run(sameTs, e1.id, e2.id);

      const hubResult = store.getNode(nHub.id)!;
      expect(hubResult.edges.map((e) => e.id)).toEqual([e2.id, e1.id]);

      // 2. hybridSearch tie-breaks identical score & updatedAt deterministically by node.id ASC
      const tieIds = ['kn_zzz_tie', 'kn_aaa_tie', 'kn_mmm_tie'];
      const rawNodes = [
        store.upsertNode({ space: 'r12-tie', slug: 'z', title: 'Tie Node', body: 'Same body' }),
        store.upsertNode({ space: 'r12-tie', slug: 'a', title: 'Tie Node', body: 'Same body' }),
        store.upsertNode({ space: 'r12-tie', slug: 'm', title: 'Tie Node', body: 'Same body' }),
      ];
      for (let i = 0; i < rawNodes.length; i += 1) {
        db.query('UPDATE mod_knowledge_nodes SET id = ?, updated_at = ? WHERE id = ?').run(
          tieIds[i]!,
          sameTs,
          rawNodes[i]!.id,
        );
      }
      const indexedNodes = tieIds.map((id) => store.getNode(id)!.node);
      await store.indexNodes(indexedNodes);

      const hits = await store.hybridSearch('tie-query', { space: 'r12-tie', mode: 'semantic', limit: 10 });
      expect(hits.map((h) => h.node.id)).toEqual(['kn_aaa_tie', 'kn_mmm_tie', 'kn_zzz_tie']);
    } finally {
      db.close();
    }
  });

  test('regression: KnowledgeGraphStore.link() and commitWorkPlanTasks() redact relation and status', () => {
    const db = new Database(':memory:');
    try {
      const store = new KnowledgeGraphStore(db);
      const fakeTok = ['ghp', '_', '9876543210fedcba9876543210fedcba9876'].join('');

      // 1. link() redacts relation and rejects blank relation
      const n1 = store.upsertNode({ space: 'r16', slug: 'from', title: 'From', body: 'Body 1' });
      const n2 = store.upsertNode({ space: 'r16', slug: 'to', title: 'To', body: 'Body 2' });
      expect(() => store.link(n1.id, n2.id, '   ')).toThrow(/relation is required/i);

      const edge = store.link(n1.id, n2.id, `uses-token-${fakeTok}`);
      expect(edge.relation).not.toContain(fakeTok);
      const fetched = store.getNode(n1.id)!;
      expect(fetched.edges[0]!.relation).not.toContain(fakeTok);

      // 2. commitWorkPlanTasks() redacts status defensively
      store.commitWorkPlanTasks({
        spaceId: 'proj-r16',
        workPlanId: 'plan-r16',
        upserts: [
          {
            taskId: 't_r16',
            status: `blocked:Bearer ${fakeTok}`,
            task: { title: 'Check status redaction' },
          },
        ],
      });
      const tasks = store.listWorkPlanTasks('proj-r16', 'plan-r16');
      expect(tasks).toHaveLength(1);
      expect(tasks[0]!.status).toBeDefined();
      expect(tasks[0]!.status!).not.toContain(fakeTok);
    } finally {
      db.close();
    }
  });

  test('regression: throwing embeddingProvider degrades cleanly to FTS5 & turn injection, and dispose() aborts in-flight knowledge.aliases.resolve without DB writes', async () => {
    const db = new Database(':memory:');
    try {
      const failingProvider: EmbeddingProvider = {
        id: 'failing-embed-know-r17',
        model: 'fail-v1',
        dimensions: 256,
        semanticRetrievalAvailable: true,
        embedBatch: async () => {
          throw new Error('knowledge embedding backend unavailable');
        },
      };

      const store = new KnowledgeGraphStore(db, { embeddingProvider: failingProvider });
      const node = store.upsertNode({
        space: 'default',
        slug: 'raft-quorum-notes',
        title: 'Raft Quorum Consensus Notes',
        body: 'Majority quorum replication guarantees linearizable leader elections.',
      });

      // 1. hybridSearch degrades cleanly to FTS5 lexical hits on mode='hybrid' and returns [] on mode='semantic'
      const hybridHits = await store.hybridSearch('linearizable leader elections', { mode: 'hybrid', limit: 5 });
      expect(hybridHits.length).toBeGreaterThan(0);
      expect(hybridHits[0]!.node.id).toBe(node.id);

      const semanticHits = await store.hybridSearch('linearizable leader elections', { mode: 'semantic', limit: 5 });
      expect(semanticHits).toEqual([]);

      // 2. buildTurnKnowledgeInjection still injects FTS5 knowledge cleanly when embedding provider throws
      const inj = await buildTurnKnowledgeInjection({
        sessionId: 'sess_r17_know',
        query: 'linearizable leader elections',
        knowledgeStore: store,
      });
      expect(inj.promptBlock).toContain('Raft Quorum Consensus Notes');
      expect(inj.record.injectedIds).toContain(node.id);
    } finally {
      db.close();
    }

    // 3. createKnowledgeModule.dispose() aborts in-flight knowledge.aliases.resolve and skips post-await alias persistence
    const dbMod = new Database(':memory:');
    try {
      const rpcs = new Map<string, (input: unknown) => Promise<unknown>>();
      let enteredResolve!: () => void;
      const resolveEntered = new Promise<void>((r) => { enteredResolve = r; });
      let releaseResolve!: () => void;
      const resolveWait = new Promise<void>((r) => { releaseResolve = r; });
      let seenSignal: AbortSignal | undefined;

      const gatedPort: JudgmentPort = {
        model: 'stub-r17-know',
        recorder: { recordReadings: () => {}, recordAction: () => {}, recordTruth: () => {} },
        ask: async <const Q extends Questions>(req: {
          readonly state: unknown;
          readonly questions: Q;
          readonly signal?: AbortSignal | undefined;
        }): Promise<JudgmentResult<Q>> => {
          seenSignal = req.signal;
          enteredResolve();
          await resolveWait;
          const answers: Record<string, unknown> = {};
          for (const [key, q] of Object.entries(req.questions)) {
            if (q.type === 'noul') answers[key] = { type: 'noul', noul: 0.99 };
          }
          return {
            requestedModel: 'stub-r17-know',
            model: 'stub-r17-know',
            answers: answers as JudgmentResult<Q>['answers'],
            usage: { inputTokens: 1, outputTokens: 1 },
            latencyMs: 1,
            requestId: 'req_r17_know',
            decisionId: 'dec_r17_know',
          };
        },
      };

      const seedStore = new KnowledgeGraphStore(dbMod);
      seedStore.upsertNode({
        space: 'default',
        slug: 'goodvibes-orchestrator',
        title: 'GoodVibes Orchestrator',
        body: 'Core daemon service managing sessions and module extensions.',
      });

      const mod = createKnowledgeModule(dbMod, { judgmentPort: () => gatedPort });
      mod.setup({
        registerRpc: (def) => { rpcs.set(def.method, def.handler as (input: unknown) => Promise<unknown>); },
        publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      });

      const pendingResolve = rpcs.get('knowledge.aliases.resolve')!({
        name: 'GV-Orch',
        context: 'core daemon',
        space: 'default',
        persist: true,
      });
      await resolveEntered;
      expect(seenSignal?.aborted).toBe(false);

      mod.dispose?.();
      expect(seenSignal?.aborted).toBe(true);
      releaseResolve();
      const res = await pendingResolve as { resolved: boolean; via: string };
      expect(res.resolved).toBe(false);

      const aliasCount = dbMod.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM mod_knowledge_aliases').get()!.c;
      expect(aliasCount).toBe(0);
      await expect(rpcs.get('knowledge.vectorStats')!({})).rejects.toThrow(/disposed/i);
    } finally {
      dbMod.close();
    }
  });

  test('regression: getGraph({ space }) queries edges restricted to returned nodeIds so >1000 newer edges in other spaces never drop target edges', () => {
    const db = new Database(':memory:');
    try {
      const store = new KnowledgeGraphStore(db);
      const targetA = store.upsertNode({ space: 'target', slug: 'a', title: 'Target A', body: 'Alpha node' });
      const targetB = store.upsertNode({ space: 'target', slug: 'b', title: 'Target B', body: 'Beta node' });
      const targetEdge = store.link(targetA.id, targetB.id, 'depends-on');

      const noisyA = store.upsertNode({ space: 'noisy', slug: 'n1', title: 'Noisy 1', body: 'Noise' });
      const noisyB = store.upsertNode({ space: 'noisy', slug: 'n2', title: 'Noisy 2', body: 'Noise' });
      const newerTs = targetEdge.createdAt + 10_000;
      const insertEdge = db.query(
        'INSERT INTO mod_knowledge_edges (id, from_id, to_id, relation, created_at) VALUES (?, ?, ?, ?, ?)',
      );
      db.transaction(() => {
        for (let i = 0; i < 1_050; i += 1) {
          insertEdge.run(`ke_noisy_${i}`, noisyA.id, noisyB.id, 'noise', newerTs + i);
        }
      })();

      const graph = store.getGraph({ space: 'target' });
      expect(graph.nodes.map((n) => n.id).sort()).toEqual([targetA.id, targetB.id].sort());
      expect(graph.edges.map((e) => e.id)).toEqual([targetEdge.id]);
      expect(graph.totalEdgeCount).toBe(1_051);

      const empty = store.getGraph({ space: 'nonexistent-space' });
      expect(empty.nodes).toHaveLength(0);
      expect(empty.edges).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  test('4 regression: withLockedSqliteCopy copies -wal/-shm as a coupled pair before main DB and aborts -shm when -wal fails or is absent', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r19-4-wal-'));
    try {
      // 1. Live WAL DB with uncheckpointed row residing in -wal: copied cleanly as a coupled pair
      const walDbPath = join(dir, 'live.sqlite');
      const liveDb = new Database(walDbPath);
      try {
        liveDb.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;');
        liveDb.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT NOT NULL)');
        liveDb.query('INSERT INTO items VALUES (?, ?)').run(1, 'from-wal-frame');
        expect(existsSync(`${walDbPath}-wal`)).toBe(true);

        const snap = withLockedSqliteCopy(walDbPath, (copy) => {
          const rows = copy.query<{ id: number; label: string }, []>('SELECT id, label FROM items').all();
          return {
            rows,
            hasWalCopy: existsSync(`${copy.filename}-wal`),
            hasShmCopy: existsSync(`${copy.filename}-shm`),
          };
        });
        expect(snap.rows).toEqual([{ id: 1, label: 'from-wal-frame' }]);
        expect(snap.hasWalCopy).toBe(true);
      } finally {
        liveDb.close();
      }

      // 2. When -wal copy fails (symlink refused by O_NOFOLLOW) while -shm is a regular file,
      //    -shm MUST be aborted so no orphaned -shm is copied alongside the main DB.
      const brokenWalDbPath = join(dir, 'broken-wal.sqlite');
      const seeded = new Database(brokenWalDbPath);
      try {
        seeded.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT NOT NULL)');
        seeded.query('INSERT INTO items VALUES (?, ?)').run(2, 'main-only-row');
      } finally {
        seeded.close();
      }
      const decoyTarget = join(dir, 'decoy.bin');
      writeFileSync(decoyTarget, 'decoy-wal-bytes');
      symlinkSync(decoyTarget, `${brokenWalDbPath}-wal`);
      writeFileSync(`${brokenWalDbPath}-shm`, Buffer.alloc(32, 0x41));

      const abortedShmSnap = withLockedSqliteCopy(brokenWalDbPath, (copy) => ({
        rows: copy.query<{ id: number; label: string }, []>('SELECT id, label FROM items').all(),
        hasWalCopy: existsSync(`${copy.filename}-wal`),
        hasShmCopy: existsSync(`${copy.filename}-shm`),
      }));
      expect(abortedShmSnap.rows).toEqual([{ id: 2, label: 'main-only-row' }]);
      expect(abortedShmSnap.hasWalCopy).toBe(false);
      expect(abortedShmSnap.hasShmCopy).toBe(false);

      // 3. When -wal is absent but a stale -shm exists, -shm is NOT copied either
      const shmOnlyDbPath = join(dir, 'shm-only.sqlite');
      const seeded2 = new Database(shmOnlyDbPath);
      try {
        seeded2.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT NOT NULL)');
        seeded2.query('INSERT INTO items VALUES (?, ?)').run(3, 'no-wal-row');
      } finally {
        seeded2.close();
      }
      writeFileSync(`${shmOnlyDbPath}-shm`, Buffer.alloc(32, 0x42));
      const noWalSnap = withLockedSqliteCopy(shmOnlyDbPath, (copy) => ({
        rows: copy.query<{ id: number; label: string }, []>('SELECT id, label FROM items').all(),
        hasWalCopy: existsSync(`${copy.filename}-wal`),
        hasShmCopy: existsSync(`${copy.filename}-shm`),
      }));
      expect(noWalSnap.rows).toEqual([{ id: 3, label: 'no-wal-row' }]);
      expect(noWalSnap.hasWalCopy).toBe(false);
      expect(noWalSnap.hasShmCopy).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('secondary indexes, conditional FTS5 rebuild, filtered vec0 KNN + batched hydration, and semanticRetrievalAvailable', async () => {
    // 1. Secondary indexes exist & re-opening an already-synced DB performs ZERO writes (no unconditional FTS5 rebuild)
    const db = new Database(':memory:');
    try {
      const store1 = new KnowledgeGraphStore(db);
      const nodeIndexes = db
        .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'mod_knowledge_nodes'")
        .all()
        .map((r) => r.name);
      expect(nodeIndexes).toContain('idx_mod_knowledge_nodes_space');
      expect(nodeIndexes).toContain('idx_mod_knowledge_nodes_updated_at');
      const edgeIndexes = db
        .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'mod_knowledge_edges'")
        .all()
        .map((r) => r.name);
      expect(edgeIndexes).toContain('idx_knowledge_edges_from');
      expect(edgeIndexes).toContain('idx_knowledge_edges_to');

      const n = store1.upsertNode({
        space: 'project:alpha',
        slug: 'wal-tuning',
        title: 'WAL Tuning Guide',
        body: 'Configure sqlite wal checkpoint intervals for low latency',
      });
      expect(store1.vectorStats().semanticRetrievalAvailable).toBe(false);

      const changesBefore = db.query<{ c: number }, []>('SELECT total_changes() AS c').get()!.c;
      const store2 = new KnowledgeGraphStore(db);
      const changesAfter = db.query<{ c: number }, []>('SELECT total_changes() AS c').get()!.c;
      expect(changesAfter).toBe(changesBefore);
      expect(store2.search('checkpoint intervals', 'project:alpha').map((r) => r.id)).toEqual([n.id]);
    } finally {
      db.close();
    }

    // 2. Legacy DB with pre-existing rows (missing FTS entries) DOES rebuild FTS5 on open
    const legacyDb = new Database(':memory:');
    try {
      legacyDb.exec(`
        CREATE TABLE mod_knowledge_nodes (
          id TEXT PRIMARY KEY,
          space TEXT NOT NULL,
          slug TEXT NOT NULL,
          title TEXT NOT NULL,
          body TEXT NOT NULL,
          source_uri TEXT,
          revision INTEGER NOT NULL DEFAULT 1,
          updated_at INTEGER NOT NULL,
          UNIQUE(space, slug)
        );
      `);
      legacyDb.query(
        'INSERT INTO mod_knowledge_nodes (id, space, slug, title, body, source_uri, revision, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?)',
      ).run('kn_legacy_fts', 'default', 'legacy-doc', 'Legacy Knowledge', 'Preexisting obsidian graph document', null, Date.now());

      const migrated = new KnowledgeGraphStore(legacyDb);
      expect(migrated.search('obsidian graph', 'default').map((r) => r.id)).toEqual(['kn_legacy_fts']);
    } finally {
      legacyDb.close();
    }

    // 3. Filtered vec0 KNN path, zero N+1 getNode() calls, high-selectivity fallback, and custom EmbeddingProvider
    const vecDb = new Database(':memory:');
    try {
      const customProvider: EmbeddingProvider = {
        id: 'custom-kb-semantic',
        model: 'embed-kb-v1',
        dimensions: 384,
        semanticRetrievalAvailable: true,
        async embedBatch(texts) {
          return texts.map((t) => {
            const v = new Array<number>(384).fill(0);
            if (t.includes('KB_TARGET')) {
              v[0] = 0.99;
              v[1] = 0.1;
            } else if (t.includes('KB_DECOY')) {
              v[0] = 0.98;
              v[1] = 0.15;
            } else if (t.includes('KB_RARE')) {
              v[0] = 0.7;
              v[1] = 0.7;
            } else {
              v[2] = 1;
            }
            return v;
          });
        },
      };

      const store = new KnowledgeGraphStore(vecDb, { embeddingProvider: customProvider });
      expect(store.vectorStats().semanticRetrievalAvailable).toBe(true);
      expect(store.getEmbeddingProvider().id).toBe('custom-kb-semantic');

      const nA = store.upsertNode({ space: 'project:target', slug: 'a', title: 'Target A', body: 'KB_TARGET doc A' });
      const nB = store.upsertNode({ space: 'project:target', slug: 'b', title: 'Target B', body: 'KB_TARGET doc B' });
      const nOther = store.upsertNode({ space: 'project:other', slug: 'o', title: 'Other', body: 'KB_TARGET other space' });
      await store.reindexStale(100);

      let getNodeCalls = 0;
      const origGetNode = store.getNode.bind(store);
      store.getNode = ((id: string) => {
        getNodeCalls += 1;
        return origGetNode(id);
      }) as typeof store.getNode;

      const filteredHits = await store.hybridSearch('KB_TARGET', {
        space: 'project:target',
        mode: 'semantic',
        limit: 5,
      });
      expect(getNodeCalls).toBe(0);
      expect(filteredHits.map((h) => h.node.id).sort()).toEqual([nA.id, nB.id].sort());
      expect(filteredHits.every((h) => h.node.id !== nOther.id)).toBe(true);

      // High-selectivity fallback when >256 rows in other spaces outrank target space in vec0
      if (store.vectorStats().backend === 'sqlite-vec') {
        const rare = store.upsertNode({ space: 'project:rare', slug: 'rare', title: 'Rare KB', body: 'KB_RARE entry' });
        const decoys = [];
        for (let i = 0; i < 260; i += 1) {
          decoys.push(
            store.upsertNode({ space: 'global', slug: `decoy-${i}`, title: `Decoy ${i}`, body: `KB_DECOY filler ${i}` }),
          );
        }
        await store.indexNodes([rare, ...decoys]);
        const rareHits = await store.hybridSearch('KB_TARGET', {
          space: 'project:rare',
          mode: 'semantic',
          limit: 3,
        });
        expect(rareHits.map((h) => h.node.id)).toEqual([rare.id]);
        expect(getNodeCalls).toBe(0);
      }

      store.getNode = origGetNode;
      store.setEmbeddingProvider(HASHED_EMBEDDING_PROVIDER);
      expect(store.vectorStats().semanticRetrievalAvailable).toBe(false);
    } finally {
      vecDb.close();
    }
  });

  test('1-hop knowledge graph traversal in hybridSearch and buildPacket respects space filters and taint boundaries', async () => {
    const db = new Database(':memory:');
    try {
      const store = new KnowledgeGraphStore(db);
      const seed = store.upsertNode({
        space: 'project:atlas',
        slug: 'hyperion-router',
        title: 'Hyperion Router',
        body: 'Primary ingress dispatcher for hyperion traffic routing.',
      });
      const outNeighbor = store.upsertNode({
        space: 'project:atlas',
        slug: 'circuit-breaker',
        title: 'Circuit Breaker Config',
        body: 'Backoff thresholds and retry jitter parameters.',
      });
      const inNeighbor = store.upsertNode({
        space: 'project:atlas',
        slug: 'load-balancer',
        title: 'Edge Load Balancer',
        body: 'TLS termination and health probes.',
      });
      const crossSpaceNeighbor = store.upsertNode({
        space: 'project:secret-other',
        slug: 'secret-plan',
        title: 'Secret Other Project',
        body: 'Confidential roadmap for another project.',
      });
      const untrustedSpaceNeighbor = store.upsertNode({
        space: 'browser-history',
        slug: 'external-site',
        title: 'Untrusted External Page',
        body: 'External web snippet that must not leak into trusted expansion.',
      });
      const externalWriterNeighbor = store.upsertNode({
        space: 'project:atlas',
        slug: 'device-note',
        title: 'External Device Note',
        body: 'Written by external paired device.',
        writtenBy: 'device:phone-9',
      });
      const twoHopNode = store.upsertNode({
        space: 'project:atlas',
        slug: 'two-hop-leaf',
        title: 'Two Hop Leaf',
        body: 'Unrelated distant leaf beyond 1-hop boundary.',
      });

      const outEdge = store.link(seed.id, outNeighbor.id, 'depends_on');
      const inEdge = store.link(inNeighbor.id, seed.id, 'forwards_to');
      store.link(seed.id, crossSpaceNeighbor.id, 'mentions');
      store.link(seed.id, untrustedSpaceNeighbor.id, 'cites');
      store.link(seed.id, externalWriterNeighbor.id, 'annotated_by');
      store.link(outNeighbor.id, twoHopNode.id, 'calls');

      // 1. Space-filtered hybridSearch surfaces outgoing & incoming 1-hop neighbors with decayed scores + viaEdge provenance
      const hits = await store.hybridSearch('hyperion router', {
        space: 'project:atlas',
        mode: 'lexical',
        limit: 10,
      });
      const seedHit = hits.find((h) => h.node.id === seed.id);
      const outHit = hits.find((h) => h.node.id === outNeighbor.id);
      const inHit = hits.find((h) => h.node.id === inNeighbor.id);

      expect(seedHit).toBeDefined();
      expect(seedHit!.viaEdge).toBeUndefined();

      expect(outHit).toBeDefined();
      expect(outHit!.score).toBeLessThan(seedHit!.score);
      expect(outHit!.score).toBeGreaterThan(0);
      expect(outHit!.viaEdge).toEqual({
        edgeId: outEdge.id,
        fromNodeId: seed.id,
        toNodeId: outNeighbor.id,
        seedNodeId: seed.id,
        relation: 'depends_on',
        direction: 'outgoing',
      });

      expect(inHit).toBeDefined();
      expect(inHit!.score).toBeLessThan(seedHit!.score);
      expect(inHit!.viaEdge).toEqual({
        edgeId: inEdge.id,
        fromNodeId: inNeighbor.id,
        toNodeId: seed.id,
        seedNodeId: seed.id,
        relation: 'forwards_to',
        direction: 'incoming',
      });

      // Space isolation, taint boundary (non-owner writtenBy), and 1-hop bound enforced
      expect(hits.some((h) => h.node.id === crossSpaceNeighbor.id)).toBe(false);
      expect(hits.some((h) => h.node.id === untrustedSpaceNeighbor.id)).toBe(false);
      expect(hits.some((h) => h.node.id === externalWriterNeighbor.id)).toBe(false);
      expect(hits.some((h) => h.node.id === twoHopNode.id)).toBe(false);
      // No duplicate IDs
      expect(new Set(hits.map((h) => h.node.id)).size).toBe(hits.length);

      // 2. Unfiltered hybridSearch still respects taint boundary (does NOT pull browser-history or external-writer neighbor)
      const unfilteredHits = await store.hybridSearch('hyperion router', { mode: 'lexical', limit: 10 });
      expect(unfilteredHits.some((h) => h.node.id === outNeighbor.id)).toBe(true);
      expect(unfilteredHits.some((h) => h.node.id === untrustedSpaceNeighbor.id)).toBe(false);
      expect(unfilteredHits.some((h) => h.node.id === externalWriterNeighbor.id)).toBe(false);

      // 3. buildPacket also performs 1-hop traversal and attaches viaEdge provenance while respecting space & taint boundaries
      const packet = store.buildPacket({ task: 'hyperion router', space: 'project:atlas', budgetTokens: 2_000 });
      const packetOut = packet.items.find((it) => it.id === outNeighbor.id);
      const packetIn = packet.items.find((it) => it.id === inNeighbor.id);
      expect(packet.items.some((it) => it.id === seed.id)).toBe(true);
      expect(packetOut?.viaEdge?.relation).toBe('depends_on');
      expect(packetIn?.viaEdge?.relation).toBe('forwards_to');
      expect(packet.items.some((it) => it.id === crossSpaceNeighbor.id)).toBe(false);
      expect(packet.items.some((it) => it.id === externalWriterNeighbor.id)).toBe(false);
    } finally {
      db.close();
    }
  });

  test('turn-injection runs contentRankBattery concurrently, falls back on deadline, includes active session memories, and returns structured provenance', async () => {
    const db = new Database(':memory:');
    try {
      const store = new KnowledgeGraphStore(db);
      const seedNode = store.upsertNode({
        space: 'project:ranktest',
        slug: 'telemetry-bus',
        title: 'Telemetry Bus',
        body: 'Streams diagnostic zeppelin spans across workers.',
      });
      const linkedNode = store.upsertNode({
        space: 'project:ranktest',
        slug: 'histogram-aggregator',
        title: 'Histogram Aggregator',
        body: 'Collects latency buckets and flushes OTLP batches.',
      });
      store.link(seedNode.id, linkedNode.id, 'exports_to');

      // 1. Concurrency proof via deterministic deferred promises (ZERO sleeps!):
      // 6 uncached candidates with default concurrency=4 must reach high-water mark === 4
      let inFlight = 0;
      let maxConcurrent = 0;
      let released = false;
      const rankResolvers: Array<() => void> = [];
      let allBatchStartedResolve!: () => void;
      const fourInFlight = new Promise<void>((resolve) => {
        allBatchStartedResolve = resolve;
      });

      const concurrentPort: JudgmentPort = {
        model: 'stub-concurrent',
        ask: async <const Q extends Questions>(req: {
          readonly state: unknown;
          readonly questions: Q;
          readonly signal?: AbortSignal | undefined;
        }): Promise<JudgmentResult<Q>> => {
          if (Object.prototype.hasOwnProperty.call(req.questions, 'scope')) {
            return {
              requestedModel: 'stub-concurrent',
              model: 'stub-concurrent',
              answers: {
                scope: {
                  type: 'choice',
                  choice: 'both',
                  confidence: 0.99,
                  probabilities: { workspace: 0.002, global: 0.002, both: 0.994, none: 0.002 },
                },
              } as unknown as JudgmentResult<Q>['answers'],
              usage: { inputTokens: 1, outputTokens: 1 },
              latencyMs: 1,
              requestId: 'req_scope_w4a',
            };
          }
          inFlight += 1;
          if (inFlight > maxConcurrent) maxConcurrent = inFlight;
          if (inFlight === 4) allBatchStartedResolve();
          if (!released) {
            await new Promise<void>((resolve) => {
              rankResolvers.push(resolve);
            });
          }
          inFlight -= 1;
          return {
            requestedModel: 'stub-concurrent',
            model: 'stub-concurrent',
            answers: {
              relevance: {
                type: 'score',
                score: 3,
                confidence: 0.99,
                legend: { '0': '0', '1': '1', '2': '2', '3': '3' },
                probabilities: { '0': 0, '1': 0, '2': 0.01, '3': 0.99 },
              },
            } as unknown as JudgmentResult<Q>['answers'],
            usage: { inputTokens: 1, outputTokens: 1 },
            latencyMs: 1,
            requestId: 'req_rank_w4a',
          };
        },
      };

      const memFixtures = [
        {
          score: 0.95,
          record: {
            id: 'mem_sess_active',
            scope: 'session' as const,
            scopeId: 'sess_ranktest_active',
            title: 'Active Session Scratchpad',
            content: 'Active session note about zeppelin span latency.',
            cls: 'fact',
            confidence: 92,
            reviewState: 'fresh' as const,
            updatedAt: Date.now(),
          },
        },
        {
          score: 0.96,
          record: {
            id: 'mem_sess_other_leak',
            scope: 'session' as const,
            scopeId: 'sess_other_user',
            title: 'Other Session Private Note',
            content: 'Other session zeppelin secret that must never leak.',
            cls: 'fact',
            confidence: 95,
            reviewState: 'fresh' as const,
            updatedAt: Date.now(),
          },
        },
        ...Array.from({ length: 5 }, (_, i) => ({
          score: 0.9 - i * 0.05,
          record: {
            id: `mem_proj_${i}`,
            scope: 'project' as const,
            scopeId: 'ranktest',
            title: `Project Zeppelin Note ${i}`,
            content: `Project note ${i} covering zeppelin instrumentation.`,
            cls: 'fact',
            confidence: 90,
            reviewState: 'fresh' as const,
            updatedAt: Date.now(),
          },
        })),
      ];

      const history = new TurnInjectionHistory();
      const injectionPromise = buildTurnKnowledgeInjection({
        sessionId: 'sess_ranktest_active',
        turnId: 'turn_w4a_1',
        query: 'Inspect zeppelin spans telemetry',
        projectId: 'ranktest',
        knowledgeStore: store,
        judgmentPort: concurrentPort,
        history,
        searchMemories: async (_q, opts) =>
          memFixtures.filter(
            (m) =>
              (opts.scope === undefined || m.record.scope === opts.scope)
              && (opts.scopeId === undefined || m.record.scopeId === opts.scopeId),
          ),
      });

      // Wait until 4 concurrent contentRankBattery calls are simultaneously in flight, then release them all
      await fourInFlight;
      expect(maxConcurrent).toBe(4);
      released = true;
      while (rankResolvers.length > 0) {
        rankResolvers.shift()!();
      }

      const res = await injectionPromise;
      expect(maxConcurrent).toBeGreaterThan(1);
      expect(maxConcurrent).toBe(4);

      // Active session memory IS included, while other-session memory is strictly excluded
      expect(res.record.memoryIds).toContain('mem_sess_active');
      expect(res.record.memoryIds).not.toContain('mem_sess_other_leak');

      // Structured provenance returned cleanly on both result and history record
      expect(res.renderedBlock).toBe(res.promptBlock);
      expect(res.renderedBlock).toContain('mem_sess_active');
      expect(res.injectedMemories.some((m) => m.id === 'mem_sess_active' && m.scope === 'session' && m.scopeId === 'sess_ranktest_active')).toBe(true);
      expect(res.injectedNodes.some((n) => n.id === seedNode.id)).toBe(true);
      const linkedProv = res.injectedNodes.find((n) => n.id === linkedNode.id);
      expect(linkedProv?.viaEdge?.relation).toBe('exports_to');

      const storedHistory = history.list('sess_ranktest_active');
      expect(storedHistory).toHaveLength(1);
      expect(storedHistory[0]!.injectedMemories.length).toBe(res.injectedMemories.length);
      expect(storedHistory[0]!.injectedNodes.length).toBe(res.injectedNodes.length);
      expect(storedHistory[0]!.nodeIds).toContain(seedNode.id);
      expect(storedHistory[0]!.nodeIds).toContain(linkedNode.id);

      // 2. Shared deadline fallback (maxTotalRankMs: 0 skips slow judgment ranking and falls back deterministically)
      let rankInvokedOnZeroDeadline = 0;
      const slowPort: JudgmentPort = {
        model: 'stub-slow',
        ask: async <const Q extends Questions>(req: { readonly questions: Q }): Promise<JudgmentResult<Q>> => {
          if (Object.prototype.hasOwnProperty.call(req.questions, 'scope')) {
            return {
              requestedModel: 'stub-slow',
              model: 'stub-slow',
              answers: {
                scope: {
                  type: 'choice',
                  choice: 'both',
                  confidence: 0.99,
                  probabilities: { workspace: 0.002, global: 0.002, both: 0.994, none: 0.002 },
                },
              } as unknown as JudgmentResult<Q>['answers'],
              usage: { inputTokens: 1, outputTokens: 1 },
              latencyMs: 1,
              requestId: 'req_scope_zero',
            };
          }
          rankInvokedOnZeroDeadline += 1;
          throw new Error('Should not be called when maxTotalRankMs is 0');
        },
      };

      const fallbackRes = await buildTurnKnowledgeInjection({
        sessionId: 'sess_ranktest_active',
        turnId: 'turn_w4a_2',
        query: 'Inspect zeppelin spans telemetry',
        projectId: 'ranktest',
        maxTotalRankMs: 0,
        knowledgeStore: store,
        judgmentPort: slowPort,
        searchMemories: async (_q, opts) =>
          memFixtures.filter(
            (m) =>
              (opts.scope === undefined || m.record.scope === opts.scope)
              && (opts.scopeId === undefined || m.record.scopeId === opts.scopeId),
          ),
      });
      expect(rankInvokedOnZeroDeadline).toBe(0);
      expect(fallbackRes.injectedMemories.some((m) => m.id === 'mem_sess_active')).toBe(true);
      expect(fallbackRes.renderedBlock.length).toBeGreaterThan(0);
    } finally {
      db.close();
    }
  });

  test('TurnInjectionHistory persists receipts in SQLite across DB reopen with bounded 32-turn/session & 256-session retention', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-turn-inj-persist-'));
    const dbPath = join(dir, 'turn-injections.db');
    const makeRecord = (sessionId: string, turnId: string, ts: number) => ({
      sessionId,
      turnId,
      timestamp: ts,
      scopeSelected: 'both' as const,
      estimatedTokens: 120,
      budgetTokens: 1500,
      truncated: false,
      injectedIds: [`mem_${turnId}`],
      memoryIds: [`mem_${turnId}`],
      nodeIds: [],
      injectedMemories: [{
        id: `mem_${turnId}`,
        title: `Memory ${turnId}`,
        scope: 'project' as const,
        cls: 'fact',
        trustTier: 'owner' as const,
        reviewState: 'fresh',
        score: 0.9,
        relevance: 0.95,
      }],
      injectedNodes: [],
      untrustedOrigins: [],
    });

    try {
      const db1 = new Database(dbPath);
      try {
        const hist1 = new TurnInjectionHistory(db1);
        // Write 36 turns into sess-ring -> bounded to latest 32 turns
        for (let i = 1; i <= 36; i += 1) {
          hist1.record(makeRecord('sess-ring', `t-${i}`, 1_000 + i));
        }
        const ringList = hist1.list('sess-ring');
        expect(ringList).toHaveLength(32);
        expect(ringList[0]!.turnId).toBe('t-5');
        expect(ringList[31]!.turnId).toBe('t-36');

        // Write 258 distinct sessions -> bounded to latest 256 sessions (evicting oldest 2!)
        for (let s = 1; s <= 258; s += 1) {
          hist1.record(makeRecord(`sess-lru-${s}`, `t-lru-${s}`, 2_000 + s));
        }
        // sess-ring was oldest and evicted; sess-lru-1 and sess-lru-2 were also evicted; sess-lru-3..258 retained!
        expect(hist1.list('sess-ring')).toEqual([]);
        expect(hist1.list('sess-lru-1')).toEqual([]);
        expect(hist1.list('sess-lru-2')).toEqual([]);
        expect(hist1.list('sess-lru-3')).toHaveLength(1);
        expect(hist1.list('sess-lru-258')).toHaveLength(1);
      } finally {
        db1.close();
      }

      // Reopen fresh SQLite handle -> receipts survive daemon restart!
      const db2 = new Database(dbPath);
      try {
        const hist2 = new TurnInjectionHistory(db2);
        const restored = hist2.list('sess-lru-258');
        expect(restored).toHaveLength(1);
        expect(restored[0]!.turnId).toBe('t-lru-258');
        expect(restored[0]!.injectedMemories[0]?.id).toBe('mem_t-lru-258');

        // deleteSession clears persisted rows cleanly
        hist2.deleteSession('sess-lru-258');
        expect(hist2.list('sess-lru-258')).toEqual([]);
      } finally {
        db2.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('KnowledgeGraphStore respects dynamic provider.dimensions (768/1024-dim) without truncating to 384 dims and updates vectorStats/vec0 on provider switch', async () => {
    const makeHighDimProvider = (dims: number, tailSignalIdx: number): EmbeddingProvider => ({
      id: `custom-highdim-${dims}`,
      model: `embed-${dims}`,
      dimensions: dims,
      semanticRetrievalAvailable: true,
      embedBatch: async (texts: readonly string[]) =>
        texts.map((text) => {
          const vec = new Array<number>(dims).fill(0);
          // Place distinguishing signal ONLY in dimensions >= 384 (truncated if hardcoded to 384!)
          if (text.includes('quantum-tail')) {
            vec[tailSignalIdx] = 1;
          } else {
            vec[tailSignalIdx + 1] = 1;
          }
          return vec;
        }),
    });

    const db = new Database(':memory:');
    try {
      const provider768 = makeHighDimProvider(768, 500);
      const store = new KnowledgeGraphStore(db, { embeddingProvider: provider768 });
      expect(store.vectorStats().dims).toBe(768);
      expect(store.vectorStats().spaceId).toContain(':768');

      const nTarget = store.upsertNode({
        space: 'research',
        slug: 'tail-a',
        title: 'Alpha Entry',
        body: 'quantum-tail observation payload',
      });
      store.upsertNode({
        space: 'research',
        slug: 'tail-b',
        title: 'Beta Entry',
        body: 'other observation payload',
      });
      expect(await store.reindexStale()).toBe(2);

      // Persisted blob byte length MUST be 768 * 4 = 3072 bytes (NOT 384 * 4 = 1536 bytes)
      const blobRow = db.query<{ len: number }, [string]>(
        'SELECT LENGTH(embedding) AS len FROM mod_knowledge_vectors WHERE node_id = ?',
      ).get(nTarget.id);
      expect(blobRow?.len).toBe(768 * 4);

      const stats768 = store.vectorStats();
      expect(stats768.dims).toBe(768);
      expect(stats768.indexedCount).toBe(2);
      expect(stats768.awaitingReembed).toBe(0);

      // Vector-only retrieval MUST discriminate on dimension 500 (proving dimensions 384..767 are preserved)
      const hits = await store.hybridSearch('quantum-tail', { mode: 'semantic', includeNeighbors: false, limit: 5 });
      expect(hits.length).toBe(1);
      expect(hits[0]?.node.id).toBe(nTarget.id);

      // Switching to a 1024-dim provider updates dims, clears incompatible blobs/vec0, and reindexes at 1024 dims
      store.setEmbeddingProvider(makeHighDimProvider(1024, 900));
      expect(store.vectorStats().dims).toBe(1024);
      expect(store.vectorStats().indexedCount).toBe(0);
      expect(store.vectorStats().awaitingReembed).toBe(2);
      expect(await store.reindexStale()).toBe(2);

      const blobRow1024 = db.query<{ len: number }, [string]>(
        'SELECT LENGTH(embedding) AS len FROM mod_knowledge_vectors WHERE node_id = ?',
      ).get(nTarget.id);
      expect(blobRow1024?.len).toBe(1024 * 4);
      expect(store.vectorStats().indexedCount).toBe(2);
      const hits1024 = await store.hybridSearch('quantum-tail', { mode: 'semantic', includeNeighbors: false, limit: 5 });
      expect(hits1024.length).toBe(1);
      expect(hits1024[0]?.node.id).toBe(nTarget.id);
    } finally {
      db.close();
    }
  });
});
