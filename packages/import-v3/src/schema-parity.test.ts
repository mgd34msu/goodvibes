import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { SHARED_MODULE_TABLE_DDLS } from '@goodvibes/contracts';
import { EventSink } from '@goodvibes/kernel';
import { importFromV3 } from './index.ts';

interface TableColumnInfo {
  readonly name: string;
  readonly type: string;
  readonly notnull: number;
  readonly dflt_value: string | null;
  readonly pk: number;
}

interface NormalizedColumn {
  readonly name: string;
  readonly type: string;
  readonly notnull: number;
  readonly dfltValue: string | null;
  readonly pk: number;
}

interface DisposableStore {
  dispose?: () => void;
  close?: () => void;
}

type StoreCtor<T extends DisposableStore = DisposableStore> = new (
  db: Database,
  options?: Record<string, unknown>,
) => T;

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..');

const PREVIOUSLY_DRIFTED_TABLES = [
  'mod_calendar_events',
  'mod_knowledge_nodes',
  'mod_schedules',
  'mod_skills',
  'mod_watchers',
  'mod_workflows',
] as const;

const ALL_SHARED_TABLES = Object.keys(SHARED_MODULE_TABLE_DDLS).sort();

function readTableColumns(db: Database, tableName: string): NormalizedColumn[] {
  const rows = db
    .query<TableColumnInfo, []>(`PRAGMA table_info("${tableName}")`)
    .all();
  return rows.map((r) => ({
    name: r.name,
    type: r.type,
    notnull: r.notnull,
    dfltValue: r.dflt_value,
    pk: r.pk,
  }));
}

async function loadStoreCtor<T extends DisposableStore>(
  moduleRelPath: string,
  exportName: string,
): Promise<StoreCtor<T>> {
  const loaded: Record<string, unknown> = await import(join(REPO_ROOT, moduleRelPath));
  const ctor = loaded[exportName];
  if (typeof ctor !== 'function') {
    throw new Error(`Expected constructor export "${exportName}" in ${moduleRelPath}`);
  }
  return ctor as StoreCtor<T>;
}

function buildFullV3Fixture(v3Dir: string, workspaceDir: string): void {
  mkdirSync(join(v3Dir, 'shared'), { recursive: true });
  mkdirSync(join(v3Dir, 'daemon', 'calendar'), { recursive: true });
  mkdirSync(join(v3Dir, 'daemon', 'schedules'), { recursive: true });
  mkdirSync(join(v3Dir, 'skills', 'deploy'), { recursive: true });
  mkdirSync(join(v3Dir, 'agent', 'routines'), { recursive: true });
  mkdirSync(workspaceDir, { recursive: true });
  writeFileSync(join(workspaceDir, 'README.md'), '# watched fixture\n', 'utf8');

  // Registered workspace project so watchers import attaches to a valid workspaceRoot
  writeFileSync(
    join(v3Dir, 'shared', 'workspace-registrations.json'),
    JSON.stringify({ registrations: [{ id: 'proj_1', name: 'fixture-repo', rootPath: workspaceDir }] }),
    'utf8',
  );

  // 1. mod_calendar_events
  writeFileSync(
    join(v3Dir, 'daemon', 'calendar', 'events.json'),
    JSON.stringify({
      events: [
        {
          id: 'evt_1',
          calendarId: 'primary',
          title: 'Architecture Sync',
          startIso: '2026-06-01T10:00:00.000Z',
          endIso: '2026-06-01T11:00:00.000Z',
          location: 'Room A',
          notes: 'Review DDL parity',
        },
      ],
    }),
    'utf8',
  );

  // 2 & 3. mod_knowledge_nodes + mod_knowledge_edges
  const knowledgeDb = new Database(join(v3Dir, 'shared', 'knowledge.sqlite'));
  try {
    knowledgeDb.exec(`
      CREATE TABLE knowledge_nodes (
        id TEXT PRIMARY KEY,
        space TEXT NOT NULL,
        slug TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        source_uri TEXT,
        revision INTEGER NOT NULL DEFAULT 1,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE knowledge_edges (
        id TEXT PRIMARY KEY,
        from_id TEXT NOT NULL,
        to_id TEXT NOT NULL,
        relation TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
    knowledgeDb
      .query('INSERT INTO knowledge_nodes (id, space, slug, title, body, source_uri, revision, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run('kn_1', 'notes', 'ddl-parity', 'DDL Parity', 'Single source of truth in contracts', null, 1, 1_700_000_000_000);
    knowledgeDb
      .query('INSERT INTO knowledge_nodes (id, space, slug, title, body, source_uri, revision, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run('kn_2', 'notes', 'schema-gate', 'Schema Gate', 'Enforced by ddl-check', null, 1, 1_700_000_000_000);
    knowledgeDb
      .query('INSERT INTO knowledge_edges (id, from_id, to_id, relation, created_at) VALUES (?, ?, ?, ?, ?)')
      .run('ke_1', 'kn_1', 'kn_2', 'enforced_by', 1_700_000_000_000);
  } finally {
    knowledgeDb.close();
  }

  // 4. mod_schedules
  writeFileSync(
    join(v3Dir, 'daemon', 'schedules', 'jobs.json'),
    JSON.stringify({
      jobs: [
        {
          id: 'sched_1',
          name: 'Morning Digest',
          cron: '0 9 * * 1-5',
          prompt: 'Summarize overnight changes',
          enabled: true,
        },
      ],
    }),
    'utf8',
  );

  // 5. mod_skills
  writeFileSync(
    join(v3Dir, 'skills', 'deploy', 'SKILL.md'),
    '---\nname: deploy-check\ndescription: Verify release readiness\ntags: [release, ops]\n---\nRun validation before release.\n',
    'utf8',
  );

  // 6. mod_watchers
  writeFileSync(
    join(v3Dir, 'shared', 'watchers.json'),
    JSON.stringify({
      watchers: [
        {
          id: 'watch_1',
          workspaceRoot: workspaceDir,
          path: 'README.md',
          label: 'Watch README',
        },
      ],
    }),
    'utf8',
  );

  // 7. mod_workflows
  writeFileSync(
    join(v3Dir, 'agent', 'routines', 'routines.json'),
    JSON.stringify({
      routines: [
        {
          id: 'wf_1',
          name: 'Release Checklist',
          description: 'Validate and summarize release',
          steps: [{ id: 's1', name: 'Check', prompt: 'Verify build status' }],
        },
      ],
    }),
    'utf8',
  );

  // 8. mod_bookmarks
  writeFileSync(
    join(v3Dir, 'bookmarks.json'),
    JSON.stringify({
      bookmarks: [
        {
          id: 'bm_1',
          url: 'https://example.com/docs',
          title: 'Example Docs',
          tags: ['reference'],
        },
      ],
    }),
    'utf8',
  );

  // 9. mod_channel_profiles
  writeFileSync(
    join(v3Dir, 'daemon', 'channel-profiles.json'),
    JSON.stringify({
      profiles: [
        {
          id: 'ch_1',
          kind: 'telegram',
          label: 'Ops Chat',
          target: '123456789',
          enabled: true,
        },
      ],
    }),
    'utf8',
  );

  // 10. mod_memories
  const memDb = new Database(join(v3Dir, 'shared', 'memory.sqlite'));
  try {
    memDb.exec(`
      CREATE TABLE memory_records (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        project TEXT,
        summary TEXT NOT NULL,
        detail TEXT NOT NULL,
        tags_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
    memDb
      .query('INSERT INTO memory_records (id, scope, project, summary, detail, tags_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('mem_1', 'global', null, 'Preferred shell', 'Uses bash on Linux', '["prefs"]', 1_700_000_000_000);
  } finally {
    memDb.close();
  }

  // 11. mod_occasions
  writeFileSync(
    join(v3Dir, 'daemon', 'occasions-state.json'),
    JSON.stringify({
      occasions: [
        {
          id: 'occ_1',
          title: 'Team Anniversary',
          kind: 'anniversary',
          month: 5,
          day: 14,
          year: 2024,
          notes: 'Celebrate milestone',
        },
      ],
    }),
    'utf8',
  );

  // 12. mod_owner_profile
  writeFileSync(
    join(v3Dir, 'shared', 'owner-profile.json'),
    JSON.stringify({
      displayName: 'Alex Operator',
      email: 'alex@example.com',
      timezone: 'UTC',
      aliases: ['alex'],
    }),
    'utf8',
  );

  // 13. mod_templates
  writeFileSync(
    join(v3Dir, 'templates.json'),
    JSON.stringify({
      templates: [
        {
          id: 'tpl_1',
          name: 'bug-report',
          scope: 'global',
          body: 'Steps to reproduce: {{steps}}',
        },
      ],
    }),
    'utf8',
  );
}

describe('import-v3 schema parity with owning modules', () => {
  test('fresh v4 DB populated by importFromV3 has 100% column parity on all 6 drifted tables (and all 13 shared tables) and enables every owning module cleanly', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'gv-schema-parity-'));
    const v3Dir = join(rootDir, 'v3');
    const workspaceDir = join(rootDir, 'workspace');
    const importedSink = new EventSink(':memory:');
    const moduleFreshDb = new Database(':memory:');
    const disposables: DisposableStore[] = [];

    try {
      buildFullV3Fixture(v3Dir, workspaceDir);

      const summary = importFromV3({ sourceDir: v3Dir, sink: importedSink });
      expect(summary.calendarEventsImported).toBe(1);
      expect(summary.knowledgeNodesImported).toBe(2);
      expect(summary.knowledgeEdgesImported).toBe(1);
      expect(summary.schedulesImported).toBe(1);
      expect(summary.skillsImported).toBe(1);
      expect(summary.watchersImported).toBe(1);
      expect(summary.workflowsImported).toBe(1);
      expect(summary.bookmarksImported).toBe(1);
      expect(summary.channelsImported).toBe(1);
      expect(summary.memoriesImported).toBe(1);
      expect(summary.occasionsImported).toBe(1);
      expect(summary.ownerProfileImported).toBe(true);
      expect(summary.templatesImported).toBe(1);

      // Snapshot every shared table schema as created solely by importFromV3
      const importedSchemas = new Map<string, NormalizedColumn[]>();
      for (const table of ALL_SHARED_TABLES) {
        const cols = readTableColumns(importedSink.db, table);
        expect(cols.length).toBeGreaterThan(0);
        importedSchemas.set(table, cols);
      }

      // Load all 12 owning module store constructors
      const CalendarStore = await loadStoreCtor<DisposableStore & { get(id: string): unknown }>(
        'modules/mod-calendar/src/index.ts',
        'CalendarStore',
      );
      const KnowledgeGraphStore = await loadStoreCtor<DisposableStore & { getGraph(): Promise<{ nodes: unknown[]; edges: unknown[] }> }>(
        'modules/mod-knowledge/src/index.ts',
        'KnowledgeGraphStore',
      );
      const ScheduleStore = await loadStoreCtor<DisposableStore & { list(): unknown[] }>(
        'modules/mod-schedules/src/index.ts',
        'ScheduleStore',
      );
      const SkillRegistry = await loadStoreCtor<DisposableStore & { list(): unknown[] }>(
        'modules/mod-skills/src/index.ts',
        'SkillRegistry',
      );
      const WatcherRegistry = await loadStoreCtor<DisposableStore & { list(): unknown[] }>(
        'modules/mod-watchers/src/index.ts',
        'WatcherRegistry',
      );
      const WorkflowEngine = await loadStoreCtor<DisposableStore & { list(): unknown[] }>(
        'modules/mod-workflows/src/index.ts',
        'WorkflowEngine',
      );
      const BookmarkStore = await loadStoreCtor<DisposableStore & { list(): unknown[] }>(
        'modules/mod-bookmarks/src/index.ts',
        'BookmarkStore',
      );
      const ChannelManager = await loadStoreCtor<DisposableStore & { listProfiles(): unknown[] }>(
        'modules/mod-channels/src/index.ts',
        'ChannelManager',
      );
      const MemoryStore = await loadStoreCtor<DisposableStore & { list(): unknown[] }>(
        'modules/mod-memory/src/index.ts',
        'MemoryStore',
      );
      const OccasionStore = await loadStoreCtor<DisposableStore & { list(): unknown[] }>(
        'modules/mod-occasions/src/index.ts',
        'OccasionStore',
      );
      const OwnerProfileStore = await loadStoreCtor<DisposableStore & { get(): unknown }>(
        'modules/mod-owner-profile/src/index.ts',
        'OwnerProfileStore',
      );
      const TemplateStore = await loadStoreCtor<DisposableStore & { list(): unknown[] }>(
        'modules/mod-templates/src/index.ts',
        'TemplateStore',
      );

      // Instantiate every owning module on a brand-new DB to obtain the live canonical schema
      disposables.push(
        new CalendarStore(moduleFreshDb),
        new KnowledgeGraphStore(moduleFreshDb),
        new ScheduleStore(moduleFreshDb),
        new SkillRegistry(moduleFreshDb),
        new WatcherRegistry(moduleFreshDb, { enableLiveWatch: false }),
        new WorkflowEngine(moduleFreshDb),
        new BookmarkStore(moduleFreshDb),
        new ChannelManager(moduleFreshDb),
        new MemoryStore(moduleFreshDb),
        new OccasionStore(moduleFreshDb),
        new OwnerProfileStore(moduleFreshDb),
        new TemplateStore(moduleFreshDb),
      );

      // Assert 100% column parity on all 6 previously drifted tables first (explicit regression check)
      for (const table of PREVIOUSLY_DRIFTED_TABLES) {
        expect(importedSchemas.get(table)).toEqual(readTableColumns(moduleFreshDb, table));
      }

      // Assert 100% column parity across ALL 13 shared tables
      for (const table of ALL_SHARED_TABLES) {
        expect(importedSchemas.get(table)).toEqual(readTableColumns(moduleFreshDb, table));
      }

      // Enable every owning module directly on the importFromV3-populated DB and verify clean boot + live reads
      const calStore = new CalendarStore(importedSink.db);
      const kgStore = new KnowledgeGraphStore(importedSink.db);
      const schedStore = new ScheduleStore(importedSink.db);
      const skillReg = new SkillRegistry(importedSink.db);
      const watchReg = new WatcherRegistry(importedSink.db, { enableLiveWatch: false });
      const wfEngine = new WorkflowEngine(importedSink.db);
      const bmStore = new BookmarkStore(importedSink.db);
      const chManager = new ChannelManager(importedSink.db);
      const memStore = new MemoryStore(importedSink.db);
      const occStore = new OccasionStore(importedSink.db);
      const ownerStore = new OwnerProfileStore(importedSink.db);
      const tplStore = new TemplateStore(importedSink.db);
      disposables.push(
        calStore,
        kgStore,
        schedStore,
        skillReg,
        watchReg,
        wfEngine,
        bmStore,
        chManager,
        memStore,
        occStore,
        ownerStore,
        tplStore,
      );

      expect(calStore.get('v3_evt_1')).not.toBeNull();
      const graph = await kgStore.getGraph();
      expect(graph.nodes.length).toBe(2);
      expect(graph.edges.length).toBe(1);
      expect(schedStore.list().length).toBe(1);
      expect(skillReg.list().length).toBe(1);
      expect(watchReg.list().length).toBe(1);
      expect(wfEngine.list().length).toBe(1);
      expect(bmStore.list().length).toBe(1);
      expect(chManager.listProfiles().length).toBe(1);
      expect(memStore.list().length).toBe(1);
      expect(occStore.list().length).toBe(1);
      expect(ownerStore.get()).not.toBeNull();
      expect(tplStore.list().length).toBe(1);

      // Post-enable schemas on importedSink.db must still match pre-enable schemas (zero hidden ALTER drift)
      for (const table of ALL_SHARED_TABLES) {
        expect(readTableColumns(importedSink.db, table)).toEqual(importedSchemas.get(table)!);
      }
    } finally {
      for (const store of disposables) {
        try { store.dispose?.(); } catch { /* ignore */ }
        try { store.close?.(); } catch { /* ignore */ }
      }
      importedSink.close();
      moduleFreshDb.close();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });
});
