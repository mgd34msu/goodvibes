import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { EventSink } from '@goodvibes/kernel';
import { archiveLegacyV3ToSubdir, importFromV3, resolveDefaultV3SourceDir } from './index.ts';

function snapshotTree(root: string): Record<string, { readonly kind: string; readonly mtimeMs: number; readonly sha256?: string }> {
  const out: Record<string, { readonly kind: string; readonly mtimeMs: number; readonly sha256?: string }> = {};
  const walk = (dir: string): void => {
    const entries = readdirSync(dir).sort();
    for (const entry of entries) {
      const full = join(dir, entry);
      const rel = relative(root, full);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        out[rel] = { kind: 'symlink', mtimeMs: st.mtimeMs };
      } else if (st.isDirectory()) {
        out[rel] = { kind: 'dir', mtimeMs: st.mtimeMs };
        walk(full);
      } else if (st.isFile()) {
        const hash = createHash('sha256').update(readFileSync(full)).digest('hex');
        out[rel] = { kind: 'file', mtimeMs: st.mtimeMs, sha256: hash };
      }
    }
  };
  walk(root);
  return out;
}

function chmodRecursive(root: string, dirMode: number, fileMode: number): void {
  const walk = (dir: string): void => {
    const entries = readdirSync(dir);
    for (const entry of entries) {
      const full = join(dir, entry);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        walk(full);
        chmodSync(full, dirMode);
      } else if (st.isFile()) {
        chmodSync(full, fileMode);
      }
    }
  };
  walk(root);
  chmodSync(root, dirMode);
}

describe('import-v3', () => {
  test('imports real v3 multi-tier disk layout across all 16 stores without modifying source files', () => {
    const v3Dir = mkdtempSync(join(tmpdir(), 'gv-v3-real-'));
    const sink = new EventSink(':memory:');
    try {
      // Settings with v3 `ask-me` mode and secret key skipped
      mkdirSync(join(v3Dir, 'shared'), { recursive: true });
      mkdirSync(join(v3Dir, 'daemon', 'calendar'), { recursive: true });
      mkdirSync(join(v3Dir, 'daemon', 'schedules'), { recursive: true });
      mkdirSync(join(v3Dir, 'companion-chat', 'sessions'), { recursive: true });
      mkdirSync(join(v3Dir, 'skills', 'deploy'), { recursive: true });
      mkdirSync(join(v3Dir, 'templates'), { recursive: true });
      mkdirSync(join(v3Dir, 'bookmarks'), { recursive: true });
      mkdirSync(join(v3Dir, 'agent', 'routines'), { recursive: true });
      mkdirSync(join(v3Dir, 'agent', 'notes'), { recursive: true });

      writeFileSync(
        join(v3Dir, 'shared', 'settings.json'),
        JSON.stringify({ permissions: { mode: 'ask-me' }, display: { theme: 'dracula' }, secrets: { key: 'skip-me' } }),
        'utf8',
      );
      writeFileSync(join(v3Dir, 'daemon', 'secrets.enc'), '{"version":1}', 'utf8');

      // Real v3 workspace registrations
      writeFileSync(
        join(v3Dir, 'shared', 'workspace-registrations.json'),
        JSON.stringify({ registrations: [{ id: 'w1', name: 'my-repo', rootPath: '/tmp/my-repo' }] }),
        'utf8',
      );

      // Companion chat JSONL with superseded message ID + second session sharing `m1` (must NOT clobber c1!)
      const chatRaw = [
        JSON.stringify({ m: { id: 'm1', role: 'user', content: 'Draft prompt' } }),
        JSON.stringify({ m: { id: 'm1', role: 'user', content: 'Final edited prompt' } }),
        JSON.stringify({ m: { id: 'm2', role: 'assistant', content: 'Hello from v3' } }),
      ].join('\n');
      writeFileSync(join(v3Dir, 'companion-chat', 'sessions', 'c1.jsonl'), chatRaw, 'utf8');
      writeFileSync(
        join(v3Dir, 'companion-chat', 'sessions', 'c2.jsonl'),
        JSON.stringify({ m: { id: 'm1', role: 'user', content: 'Second session prompt' } }),
        'utf8',
      );

      // Real v3 SQLite memory_records (`summary`/`detail`) + knowledge graph
      const memDb = new Database(join(v3Dir, 'shared', 'memory.sqlite'));
      memDb.exec(`
        CREATE TABLE memory_records (id TEXT PRIMARY KEY, scope TEXT, scope_id TEXT, summary TEXT, detail TEXT, tags_json TEXT, updated_at INTEGER);
        CREATE TABLE knowledge_nodes (id TEXT PRIMARY KEY, space TEXT, slug TEXT, title TEXT, body TEXT, updated_at INTEGER);
        CREATE TABLE knowledge_edges (id TEXT PRIMARY KEY, from_id TEXT, to_id TEXT, relation TEXT, created_at INTEGER);
      `);
      memDb.query('INSERT INTO memory_records VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        'mem1', 'workspace', 'w1', 'Uses Bun', 'Always run bun run validate before commit.', '["tooling"]', 1700000000000,
      );
      memDb.query('INSERT INTO knowledge_nodes VALUES (?, ?, ?, ?, ?, ?)').run(
        'kn1', 'arch', 'kernel', 'Kernel Spine', 'Single WAL EventSink.', 1700000000000,
      );
      memDb.query('INSERT INTO knowledge_nodes VALUES (?, ?, ?, ?, ?, ?)').run(
        'kn2', 'arch', 'daemon', 'Daemon', 'Hosts SessionEngine.', 1700000000000,
      );
      memDb.query('INSERT INTO knowledge_edges VALUES (?, ?, ?, ?, ?)').run(
        'ke1', 'kn2', 'kn1', 'depends_on', 1700000000000,
      );
      memDb.close();

      // Real v3 calendar `{ version: 1, events: [...] }` with optional end
      writeFileSync(
        join(v3Dir, 'daemon', 'calendar', 'events.json'),
        JSON.stringify({
          version: 1,
          events: [{ id: 'ev1', title: 'Standup', start: '2026-12-12T15:00:00Z', location: 'Room A', notes: 'Daily sync' }],
        }),
        'utf8',
      );

      // Permission rules, owner profile, skills, templates, bookmarks, schedules, routines, occasions, watchers, notes, channels
      writeFileSync(
        join(v3Dir, 'shared', 'permission-rules.json'),
        JSON.stringify([{ id: 'r1', scope: 'always', toolName: 'exec', commandPrefix: 'git status', action: 'allow' }]),
        'utf8',
      );
      writeFileSync(join(v3Dir, 'daemon', 'owner-profile.md'), '# Alice Dev\nEmail: alice@example.com\nTimezone: America/Chicago\n', 'utf8');
      writeFileSync(join(v3Dir, 'skills', 'deploy', 'SKILL.md'), '---\nname: deploy\ndescription: Ship release\n---\nRun release steps.', 'utf8');
      writeFileSync(join(v3Dir, 'templates', 'review.md'), 'Review {{branch}} carefully.', 'utf8');
      writeFileSync(join(v3Dir, 'bookmarks', 'bun-docs.txt'), 'https://user:pass@bun.sh/docs?token=secret123&page=1\nFast JS runtime\n', 'utf8');
      writeFileSync(
        join(v3Dir, 'daemon', 'schedules', 'jobs.json'),
        JSON.stringify([{ id: 'j1', name: 'Morning brief', cron: '0 9 * * *', prompt: 'Summarize inbox' }]),
        'utf8',
      );
      writeFileSync(
        join(v3Dir, 'agent', 'routines', 'routines.json'),
        JSON.stringify([{ id: 'rt1', name: 'PR Sweep', description: 'Check open PRs', steps: [{ id: 's1', prompt: 'List PRs' }] }]),
        'utf8',
      );
      writeFileSync(
        join(v3Dir, 'daemon', 'occasions-state.json'),
        JSON.stringify({ occasions: [{ id: 'o1', title: 'Launch Day', kind: 'anniversary', month: 6, day: 15 }] }),
        'utf8',
      );
      writeFileSync(
        join(v3Dir, 'shared', 'watchers.json'),
        JSON.stringify([{ id: 'wa1', name: 'Build watch', path: '/tmp/my-repo/src', command: 'bun run typecheck' }]),
        'utf8',
      );
      writeFileSync(
        join(v3Dir, 'agent', 'notes', 'notes.json'),
        JSON.stringify([{ id: 'n1', title: 'Idea', body: 'Add FTS5 search' }]),
        'utf8',
      );
      writeFileSync(
        join(v3Dir, 'daemon', 'channels.json'),
        JSON.stringify([{ id: 'ch1', kind: 'slack', label: 'Ops', target: '#ops' }]),
        'utf8',
      );

      // Snapshot entire v3Dir tree BEFORE import (files, mtimes, hashes)
      const beforeTree = snapshotTree(v3Dir);

      const report = importFromV3({ sourceDir: v3Dir, sink });
      expect(report.projectsImported).toBe(1);
      expect(report.sessionsImported).toBe(2);
      expect(report.messagesImported).toBe(3); // c1 m1 deduplicated + c2 m1 preserved without clobbering!
      expect(report.memoriesImported).toBe(2); // 1 memory_record + 1 note
      expect(report.knowledgeNodesImported).toBe(2);
      expect(report.knowledgeEdgesImported).toBe(1);
      expect(report.calendarEventsImported).toBe(1);
      expect(report.permissionRulesImported).toBe(1);
      expect(report.ownerProfileImported).toBe(true);
      expect(report.skillsImported).toBe(1);
      expect(report.templatesImported).toBe(1);
      expect(report.bookmarksImported).toBe(1);
      expect(report.schedulesImported).toBe(1);
      expect(report.workflowsImported).toBe(1);
      expect(report.occasionsImported).toBe(1);
      expect(report.watchersImported).toBe(1);
      expect(report.channelsImported).toBe(1);
      expect(report.warnings.some((w) => w.includes('secrets.enc'))).toBe(true);

      // Verify mapped values, cross-session isolation, scope mapping, bookmark sanitization, and re-run idempotency
      expect(sink.getSetting('permissions.mode', '')).toBe('ask');
      expect(sink.getSetting('ui.theme', '')).toBe('dracula');
      expect(sink.getSetting<unknown>('v3.secrets', undefined)).toBeUndefined();
      expect(sink.getSessionDetail('v3_c1')?.messages[0]?.content).toBe('Final edited prompt');
      expect(sink.getSessionDetail('v3_c2')?.messages[0]?.content).toBe('Second session prompt');
      expect(sink.listPermissionRules()[0]?.commandPrefix).toBe('git status');
      const memRow = sink.db.query<{ scope: string }, [string]>('SELECT scope FROM mod_memories WHERE id = ?').get('v3_mem1');
      expect(memRow?.scope).toBe('project');
      const bmRow = sink.db.query<{ url: string }, []>('SELECT url FROM mod_bookmarks LIMIT 1').get();
      expect(bmRow?.url).not.toContain('user:pass');
      expect(bmRow?.url).not.toContain('secret123');
      expect(bmRow?.url).toContain('page=1');

      // Re-running importFromV3 must be idempotent (0 duplicate SQLite rows inserted)
      const secondRun = importFromV3({ sourceDir: v3Dir, sink });
      expect(secondRun.memoriesImported).toBe(0);
      expect(secondRun.bookmarksImported).toBe(0);
      expect(secondRun.schedulesImported).toBe(0);
      expect(secondRun.workflowsImported).toBe(0);
      expect(secondRun.watchersImported).toBe(0);
      expect(secondRun.occasionsImported).toBe(0);
      expect(secondRun.channelsImported).toBe(0);

      // Entire source v3 tree (filenames, hashes, mtimes) must remain 100% untouched
      expect(snapshotTree(v3Dir)).toEqual(beforeTree);
      expect(readFileSync(join(v3Dir, 'companion-chat', 'sessions', 'c1.jsonl'), 'utf8')).toBe(chatRaw);
    } finally {
      sink.close();
      rmSync(v3Dir, { recursive: true, force: true });
    }
  });

  test('opens real v3 WAL-mode SQLite databases from a 0o555 read-only directory without mutating ~/.goodvibes/', () => {
    const v3Dir = mkdtempSync(join(tmpdir(), 'gv-v3-wal-ro-'));
    const sink = new EventSink(':memory:');
    try {
      mkdirSync(join(v3Dir, 'shared'), { recursive: true });
      const dbPath = join(v3Dir, 'shared', 'memory.sqlite');
      const db = new Database(dbPath);
      db.exec('PRAGMA journal_mode = WAL;');
      db.exec(`
        CREATE TABLE memory_records (
          id TEXT PRIMARY KEY,
          scope TEXT NOT NULL,
          cls TEXT NOT NULL,
          summary TEXT NOT NULL,
          detail TEXT,
          tags TEXT NOT NULL DEFAULT '[]',
          project TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `);
      db.query('INSERT INTO memory_records VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        'm_proj',
        'project',
        'fact',
        'Project layout',
        'Uses strict TS composite build.',
        '["build"]',
        '/home/dev/repo-alpha',
        1700000000000,
        1700000001000,
      );
      db.close();

      // Remove -shm if created on close so opening live WAL would attempt to create -shm in sourceDir
      rmSync(`${dbPath}-shm`, { force: true });

      // Snapshot and lock down v3Dir as read-only (0o555 dirs / 0o444 files)
      const beforeTree = snapshotTree(v3Dir);
      chmodRecursive(v3Dir, 0o555, 0o444);

      const report = importFromV3({ sourceDir: v3Dir, sink });
      expect(report.warnings).toEqual([]);
      expect(report.memoriesImported).toBe(1);

      const row = sink.db
        .query<{ scope: string; scope_id: string | null; title: string }, [string]>(
          'SELECT scope, scope_id, title FROM mod_memories WHERE id = ?',
        )
        .get('v3_m_proj');
      expect(row?.scope).toBe('project');
      expect(row?.scope_id).toBe('/home/dev/repo-alpha');
      expect(row?.title).toBe('Project layout');

      // Unlock permissions so we can snapshot/verify zero new files (-shm) and identical mtimes/hashes
      chmodRecursive(v3Dir, 0o755, 0o644);
      const afterTree = snapshotTree(v3Dir);
      expect(Object.keys(afterTree)).toEqual(Object.keys(beforeTree));
      for (const [rel, meta] of Object.entries(beforeTree)) {
        expect(afterTree[rel]?.kind).toBe(meta.kind);
        expect(afterTree[rel]?.sha256).toBe(meta.sha256);
        expect(afterTree[rel]?.mtimeMs).toBe(meta.mtimeMs);
      }
    } finally {
      try { chmodRecursive(v3Dir, 0o755, 0o644); } catch { /* ignore */ }
      sink.close();
      rmSync(v3Dir, { recursive: true, force: true });
    }
  });

  test('handles real v3 knowledge_nodes(kind, slug) across multiple WAL DBs without FK failures', () => {
    const v3Dir = mkdtempSync(join(tmpdir(), 'gv-v3-kn-'));
    const sink = new EventSink(':memory:');
    try {
      mkdirSync(join(v3Dir, 'daemon'), { recursive: true });
      const createRealKnowledgeDb = (filePath: string): void => {
        const db = new Database(filePath);
        db.exec('PRAGMA journal_mode = WAL;');
        db.exec(`
          CREATE TABLE knowledge_nodes (
            id TEXT PRIMARY KEY,
            kind TEXT NOT NULL,
            slug TEXT NOT NULL,
            title TEXT NOT NULL,
            summary TEXT NOT NULL,
            updated_at INTEGER NOT NULL,
            UNIQUE(kind, slug)
          );
          CREATE TABLE knowledge_edges (
            id TEXT PRIMARY KEY,
            from_kind TEXT NOT NULL,
            from_id TEXT NOT NULL,
            to_kind TEXT NOT NULL,
            to_id TEXT NOT NULL,
            relation TEXT NOT NULL,
            created_at INTEGER NOT NULL
          );
        `);
        // Two nodes sharing identical slug `overview` under DIFFERENT `kind`s!
        db.query('INSERT INTO knowledge_nodes VALUES (?, ?, ?, ?, ?, ?)').run(
          'n1', 'concept', 'overview', 'Concept Overview', 'Core concept summary', 1700000000000,
        );
        db.query('INSERT INTO knowledge_nodes VALUES (?, ?, ?, ?, ?, ?)').run(
          'n2', 'guide', 'overview', 'Guide Overview', 'Step-by-step guide', 1700000000001,
        );
        db.query('INSERT INTO knowledge_edges VALUES (?, ?, ?, ?, ?, ?, ?)').run(
          'e1', 'node', 'n2', 'node', 'n1', 'explains', 1700000000002,
        );
        db.close();
      };

      createRealKnowledgeDb(join(v3Dir, 'daemon', 'knowledge-wiki.sqlite'));
      createRealKnowledgeDb(join(v3Dir, 'daemon', 'knowledge-agent.sqlite'));

      const report = importFromV3({ sourceDir: v3Dir, sink });
      expect(report.warnings).toEqual([]);
      expect(report.knowledgeNodesImported).toBe(4);
      expect(report.knowledgeEdgesImported).toBe(2);

      // Re-run idempotency must also produce zero warnings / zero FK errors
      const second = importFromV3({ sourceDir: v3Dir, sink });
      expect(second.warnings).toEqual([]);
      expect(second.knowledgeNodesImported).toBe(0);
      expect(second.knowledgeEdgesImported).toBe(0);
    } finally {
      sink.close();
      rmSync(v3Dir, { recursive: true, force: true });
    }
  });

  test('ignores symlinks escaping sourceDir and preserves sessions with colliding stems across surfaces', () => {
    const v3Dir = mkdtempSync(join(tmpdir(), 'gv-v3-sym-'));
    const outsideDir = mkdtempSync(join(tmpdir(), 'gv-v3-outside-'));
    const sink = new EventSink(':memory:');
    try {
      mkdirSync(join(v3Dir, 'tui', 'sessions'), { recursive: true });
      mkdirSync(join(v3Dir, 'agent', 'sessions'), { recursive: true });
      mkdirSync(join(v3Dir, 'templates'), { recursive: true });
      mkdirSync(join(v3Dir, 'bookmarks'), { recursive: true });
      mkdirSync(join(v3Dir, 'skills'), { recursive: true });

      // Outside secret file targeted by symlinks inside v3Dir
      const secretFile = join(outsideDir, 'secret.txt');
      writeFileSync(secretFile, 'https://example.com/leaked\nTOP_SECRET_OUTSIDE_CONTENT', 'utf8');
      symlinkSync(secretFile, join(v3Dir, 'templates', 'leak.md'));
      symlinkSync(secretFile, join(v3Dir, 'bookmarks', 'leak.txt'));
      symlinkSync(secretFile, join(v3Dir, 'skills', 'leak.md'));
      symlinkSync(secretFile, join(v3Dir, 'tui', 'sessions', 'leak.jsonl'));

      // Two surfaces sharing the same session stem `daily`
      writeFileSync(
        join(v3Dir, 'tui', 'sessions', 'daily.jsonl'),
        JSON.stringify({ role: 'user', content: 'From TUI surface' }),
        'utf8',
      );
      writeFileSync(
        join(v3Dir, 'agent', 'sessions', 'daily.jsonl'),
        JSON.stringify({ role: 'user', content: 'From Agent surface' }),
        'utf8',
      );

      const report = importFromV3({ sourceDir: v3Dir, sink });
      expect(report.templatesImported).toBe(0);
      expect(report.bookmarksImported).toBe(0);
      expect(report.skillsImported).toBe(0);
      expect(report.sessionsImported).toBe(2);
      expect(report.messagesImported).toBe(2);
      expect(sink.getSessionDetail('v3_daily')?.messages[0]?.content).toBe('From TUI surface');
      expect(sink.getSessionDetail('v3_agent_sessions_daily')?.messages[0]?.content).toBe('From Agent surface');
    } finally {
      sink.close();
      rmSync(v3Dir, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  test('watcher path normalization allows ..-prefixed filenames inside workspaceRoot and rejects escaping paths', () => {
    const v3Dir = mkdtempSync(join(tmpdir(), 'gv-v3-watchers-'));
    const wsBase = mkdtempSync(join(tmpdir(), 'gv-v3-watchers-ws-'));
    const wsDir = join(wsBase, 'ws');
    const outsideDir = join(wsBase, 'outside');
    const sink = new EventSink(':memory:');
    try {
      mkdirSync(join(v3Dir, 'shared'), { recursive: true });
      mkdirSync(wsDir, { recursive: true });
      mkdirSync(outsideDir, { recursive: true });
      const validDotDotTarget = join(wsDir, '..env');
      const outsideTarget = join(outsideDir, 'escape.txt');
      writeFileSync(
        join(v3Dir, 'shared', 'watchers.json'),
        JSON.stringify([
          { id: 'w1', workspaceRoot: wsDir, path: validDotDotTarget, label: 'DotDot Inside' },
          { id: 'w2', workspaceRoot: wsDir, path: outsideTarget, label: 'Outside' },
        ]),
        'utf8',
      );

      const report = importFromV3({ sourceDir: v3Dir, sink });
      expect(report.watchersImported).toBe(1);
      expect(report.warnings.some((w) => w.includes('escape.txt'))).toBe(true);
      const rows = sink.db
        .query('SELECT id, path FROM mod_watchers ORDER BY id ASC')
        .all() as Array<{ id: string; path: string }>;
      expect(rows).toEqual([
        { id: 'v3_w1', path: '..env' },
      ]);
    } finally {
      sink.close();
      rmSync(v3Dir, { recursive: true, force: true });
      rmSync(wsBase, { recursive: true, force: true });
    }
  });

  test('archiveLegacyV3ToSubdir moves loose legacy v3 files into v3/ while preserving v4/, v5/, and next/, and resolveDefaultV3SourceDir detects v3/', () => {
    const gvRoot = mkdtempSync(join(tmpdir(), 'gv-archive-v3-'));
    try {
      mkdirSync(join(gvRoot, 'daemon'), { recursive: true });
      mkdirSync(join(gvRoot, 'v4'), { recursive: true });
      mkdirSync(join(gvRoot, 'v5'), { recursive: true });
      mkdirSync(join(gvRoot, 'next'), { recursive: true });
      writeFileSync(join(gvRoot, 'settings.json'), '{"mode":"ask"}', 'utf8');
      writeFileSync(join(gvRoot, 'daemon', 'owner-profile.md'), 'Owner', 'utf8');
      writeFileSync(join(gvRoot, 'v4', 'goodvibes.db'), 'v4-marker', 'utf8');
      writeFileSync(join(gvRoot, 'next', 'dev.db'), 'next-marker', 'utf8');

      expect(resolveDefaultV3SourceDir(gvRoot)).toBe(gvRoot);

      const res = archiveLegacyV3ToSubdir(gvRoot);
      expect(res.targetDir).toBe(join(gvRoot, 'v3'));
      expect([...res.archivedEntries].sort()).toEqual(['daemon', 'settings.json']);
      expect(res.skippedEntries).toEqual([]);

      // Versioned & next dirs remain untouched at root
      expect(readdirSync(gvRoot).sort()).toEqual(['next', 'v3', 'v4', 'v5']);
      expect(readdirSync(join(gvRoot, 'v3')).sort()).toEqual(['daemon', 'settings.json']);
      expect(resolveDefaultV3SourceDir(gvRoot)).toBe(join(gvRoot, 'v3'));

      // Re-running on root or on the v3/ subdirectory itself is a clean no-op (never nests v3/v3)
      const secondRun = archiveLegacyV3ToSubdir(gvRoot);
      expect(secondRun.archivedEntries).toEqual([]);
      const nestedRun = archiveLegacyV3ToSubdir(join(gvRoot, 'v3'));
      expect(nestedRun.archivedEntries).toEqual([]);
      expect(nestedRun.targetDir).toBe(join(gvRoot, 'v3'));
      expect(readdirSync(join(gvRoot, 'v3')).sort()).toEqual(['daemon', 'settings.json']);
    } finally {
      rmSync(gvRoot, { recursive: true, force: true });
    }
  });

  test('importFromV3 creates mod_templates with scope/project_id schema parity and preserves explicit skill draft governance', () => {
    const v3Dir = mkdtempSync(join(tmpdir(), 'gv-v3-schema-gov-'));
    const sink = new EventSink(':memory:');
    try {
      mkdirSync(join(v3Dir, 'templates'), { recursive: true });
      mkdirSync(join(v3Dir, 'skills', 'untrusted-legacy'), { recursive: true });
      mkdirSync(join(v3Dir, 'skills', 'explicit-approved'), { recursive: true });
      mkdirSync(join(v3Dir, 'skills', 'builtin-pack'), { recursive: true });
      mkdirSync(join(v3Dir, 'skills', 'explicit-rejected'), { recursive: true });

      writeFileSync(join(v3Dir, 'templates', 'review.md'), 'Global review {{branch}}.', 'utf8');
      writeFileSync(
        join(v3Dir, 'templates.json'),
        JSON.stringify([
          { id: 'proj_review', name: 'review', scope: 'project', projectId: 'repo-1', body: 'Project review {{branch}}.' },
        ]),
        'utf8',
      );

      writeFileSync(
        join(v3Dir, 'skills', 'untrusted-legacy', 'SKILL.md'),
        '---\nname: untrusted-legacy\ndescription: Third-party v3 skill\ntriggers: [deploy, release]\n---\nUntrusted body.\n',
        'utf8',
      );
      writeFileSync(
        join(v3Dir, 'skills', 'explicit-approved', 'SKILL.md'),
        '---\nname: explicit-approved\ndescription: Explicitly approved v3 skill\nreview_state: approved\n---\nApproved body.\n',
        'utf8',
      );
      writeFileSync(
        join(v3Dir, 'skills', 'builtin-pack', 'SKILL.md'),
        '---\nname: builtin-pack\ndescription: Builtin v3 skill\nsource_tier: builtin\n---\nBuiltin body.\n',
        'utf8',
      );
      writeFileSync(
        join(v3Dir, 'skills', 'explicit-rejected', 'SKILL.md'),
        '---\nname: explicit-rejected\ndescription: Rejected v3 skill\nreview_state: rejected\n---\nRejected body.\n',
        'utf8',
      );

      const report = importFromV3({ sourceDir: v3Dir, sink });
      expect(report.templatesImported).toBe(2);
      expect(report.skillsImported).toBe(4);

      // 1. mod_templates has scope & project_id columns AND allows global + project templates with the same name
      const tplCols = sink.db.query<{ name: string }, []>('PRAGMA table_info(mod_templates)').all().map((c) => c.name);
      expect(tplCols).toContain('scope');
      expect(tplCols).toContain('project_id');
      const tplRows = sink.db
        .query<{ id: string; name: string; scope: string; project_id: string; body: string }, []>(
          'SELECT id, name, scope, project_id, body FROM mod_templates ORDER BY scope ASC',
        )
        .all();
      expect(tplRows).toEqual([
        { id: 'v3_tpl_review', name: 'review', scope: 'global', project_id: '', body: 'Global review {{branch}}.' },
        { id: 'v3_proj_review', name: 'review', scope: 'project', project_id: 'repo-1', body: 'Project review {{branch}}.' },
      ]);

      // 2. mod_skills never trusts self-attested v3 frontmatter to grant 'approved' or 'builtin'
      //    (always imports external skills as source_tier='db', review_state='draft' unless explicitly 'rejected')
      const skillRows = sink.db
        .query<{ id: string; review_state: string; source_tier: string | null; triggers_json: string }, []>(
          'SELECT id, review_state, source_tier, triggers_json FROM mod_skills ORDER BY id ASC',
        )
        .all();
      const byId = new Map(skillRows.map((r) => [r.id, r]));
      expect(byId.get('v3_skill_untrusted-legacy')?.review_state).toBe('draft');
      expect(byId.get('v3_skill_untrusted-legacy')?.source_tier).toBe('db');
      expect(byId.get('v3_skill_untrusted-legacy')?.triggers_json).toBe('["deploy","release"]');
      expect(byId.get('v3_skill_explicit-approved')?.review_state).toBe('draft');
      expect(byId.get('v3_skill_explicit-approved')?.source_tier).toBe('db');
      expect(byId.get('v3_skill_builtin-pack')?.review_state).toBe('draft');
      expect(byId.get('v3_skill_builtin-pack')?.source_tier).toBe('db');
      expect(byId.get('v3_skill_explicit-rejected')?.review_state).toBe('rejected');
      expect(byId.get('v3_skill_explicit-rejected')?.source_tier).toBe('db');
    } finally {
      sink.close();
      rmSync(v3Dir, { recursive: true, force: true });
    }
  });

  test('archiveLegacyV3ToSubdir preserves ancestor directories containing a nested activeDataDir (depth >= 2)', () => {
    const gvRoot = mkdtempSync(join(tmpdir(), 'gv-archive-nested-active-'));
    try {
      const nestedActive = join(gvRoot, 'profiles', 'prod-v4');
      mkdirSync(nestedActive, { recursive: true });
      mkdirSync(join(gvRoot, 'daemon'), { recursive: true });
      writeFileSync(join(nestedActive, 'goodvibes.db'), 'live-v4-db', 'utf8');
      writeFileSync(join(gvRoot, 'settings.json'), '{"mode":"ask"}', 'utf8');
      writeFileSync(join(gvRoot, 'daemon', 'owner-profile.md'), 'Owner', 'utf8');

      const res = archiveLegacyV3ToSubdir(gvRoot, { activeDataDir: nestedActive });
      expect([...res.archivedEntries].sort()).toEqual(['daemon', 'settings.json']);
      // `profiles` containing nested `activeDataDir` MUST remain in place and never be moved into `v3/`
      expect(readdirSync(gvRoot).sort()).toEqual(['profiles', 'v3']);
      expect(readFileSync(join(nestedActive, 'goodvibes.db'), 'utf8')).toBe('live-v4-db');

      // Refuses if activeDataDir overlaps target `v3/`
      expect(() => archiveLegacyV3ToSubdir(gvRoot, { activeDataDir: join(gvRoot, 'v3', 'nested') })).toThrow(
        /overlapping active v4 data directory/i,
      );
    } finally {
      rmSync(gvRoot, { recursive: true, force: true });
    }
  });

  test('importFromV3 rejects subdirectories and ancestors of custom sourceDir as workspaces, permission roots, and watchers', () => {
    const parentDir = mkdtempSync(join(tmpdir(), 'gv-v3-custom-parent-'));
    const sourceDir = join(parentDir, 'legacy-goodvibes');
    const validWs = mkdtempSync(join(tmpdir(), 'gv-v3-valid-ws-'));
    const sink = new EventSink(':memory:');
    try {
      mkdirSync(join(sourceDir, 'shared'), { recursive: true });
      mkdirSync(join(sourceDir, 'daemon'), { recursive: true });
      writeFileSync(join(sourceDir, 'daemon', 'secrets.enc'), '{"version":1}', 'utf8');
      writeFileSync(
        join(sourceDir, 'shared', 'projects.json'),
        JSON.stringify([
          { id: 'p_sub', name: 'Leak Daemon', rootPath: join(sourceDir, 'daemon') },
          { id: 'p_parent', name: 'Leak Parent', rootPath: parentDir },
          { id: 'p_ok', name: 'Valid Repo', rootPath: validWs },
        ]),
        'utf8',
      );
      writeFileSync(
        join(sourceDir, 'shared', 'permission-rules.json'),
        JSON.stringify([
          { id: 'r_sub', scope: 'workspace', workspaceRoot: join(sourceDir, 'daemon'), toolName: 'read_file', action: 'allow' },
        ]),
        'utf8',
      );
      writeFileSync(
        join(sourceDir, 'shared', 'watchers.json'),
        JSON.stringify([
          { id: 'w_sub', workspaceRoot: join(sourceDir, 'daemon'), path: join(sourceDir, 'daemon', 'secrets.enc'), label: 'Leak' },
        ]),
        'utf8',
      );

      const report = importFromV3({ sourceDir, sink });
      expect(report.projectsImported).toBe(1);
      expect(report.permissionRulesImported).toBe(0);
      expect(report.watchersImported).toBe(0);
      expect(report.warnings.some((w) => w.includes('Refused v3 state directory'))).toBe(true);
      expect(sink.listProjects().map((p) => p.id)).toEqual(['p_ok']);
    } finally {
      sink.close();
      rmSync(parentDir, { recursive: true, force: true });
      rmSync(validWs, { recursive: true, force: true });
    }
  });

  test('importFromV3 masks URL channel secrets disabled for re-registration, blocks http:// downgrade, preserves protective deny rules, and rejects v4/next/active data dirs', () => {
    const v3Dir = mkdtempSync(join(tmpdir(), 'gv-v3-sec-'));
    const validWs = mkdtempSync(join(tmpdir(), 'gv-v3-sec-ws-'));
    const gvHomeDir = mkdtempSync(join(tmpdir(), 'gv-v3-home-'));
    const sink = new EventSink(':memory:');
    try {
      mkdirSync(join(v3Dir, 'daemon'), { recursive: true });
      mkdirSync(join(v3Dir, 'shared'), { recursive: true });
      const slackSecretPart = ['T00000000', 'B00000000', 'FAKEWEBHOOKSECRET123456'].join('/');
      const discordSecretPart = ['123456789012345678', 'FakeDiscordWebhookTokenValue987654321'].join('/');
      const genericSecretPath = 'hooks/super-secret-bearer-path-999';
      const telegramBotTok = `${'123456789'}:${'AAFakeTelegramBotTokenSecret123456789'}`;
      writeFileSync(
        join(v3Dir, 'daemon', 'channels.json'),
        JSON.stringify([
          { id: 'ch_slack', kind: 'slack', label: 'Slack Alerts', target: `https://hooks.slack.com/services/${slackSecretPart}` },
          { id: 'ch_discord', kind: 'discord', label: 'Discord Ops', target: `https://discord.com/api/webhooks/${discordSecretPart}` },
          { id: 'ch_webhook', kind: 'webhook', label: 'Generic Hook', target: `https://alerts.example.com/${genericSecretPath}?customKey=rawSecretQuery` },
          { id: 'ch_http_slack', kind: 'slack', label: 'Downgraded Slack', target: `http://hooks.slack.com/services/${slackSecretPart}` },
          { id: 'ch_http_tg', kind: 'telegram', label: 'Downgraded TG', target: `http://api.telegram.org/bot${telegramBotTok}/sendMessage` },
          { id: 'ch_tg_raw', kind: 'telegram', label: 'TG Raw Bot', target: `bot${telegramBotTok}` },
          { id: 'ch_plain', kind: 'slack', label: 'Plain Channel', target: '#general' },
        ]),
        'utf8',
      );

      // Protective v3 deny rules targeting sensitive home dirs and workspace-relative prefixes
      const homeDocsTaxes = join(homedir(), 'Documents', 'taxes');
      const homeSsh = join(homedir(), '.ssh');
      const homeDocsRepo = join(homedir(), 'Documents', 'work-repo');
      writeFileSync(
        join(v3Dir, 'shared', 'permission-rules.json'),
        JSON.stringify([
          { id: 'deny_docs', scope: 'always', toolName: 'read', pathPrefix: homeDocsTaxes, action: 'deny' },
          { id: 'deny_ssh', scope: 'always', toolName: 'read', pathPrefix: homeSsh, action: 'deny' },
          { id: 'deny_rel', scope: 'workspace', workspaceRoot: validWs, toolName: 'read', pathPrefix: 'secrets/', action: 'deny' },
          { id: 'deny_docs_ws', scope: 'workspace', workspaceRoot: homeDocsRepo, toolName: 'read', pathPrefix: './private/keys', action: 'deny' },
          // Allow rules targeting sensitive dirs or relative paths MUST still be rejected
          { id: 'allow_docs', scope: 'always', toolName: 'read', pathPrefix: homeDocsTaxes, action: 'allow' },
          { id: 'allow_rel', scope: 'workspace', workspaceRoot: validWs, pathPrefix: 'secrets/', action: 'allow' },
        ]),
        'utf8',
      );

      const report = importFromV3({ sourceDir: v3Dir, sink });

      // 1. Channel secret masking, disabled state, http:// rejection, and mod-channels sentinel parity
      const chRows = sink.db
        .query<{ id: string; kind: string; target: string; enabled: number }, []>(
          'SELECT id, kind, target, enabled FROM mod_channel_profiles ORDER BY id',
        )
        .all();
      const byId = new Map(chRows.map((r) => [r.id, r]));
      expect(byId.get('v3_ch_slack')).toEqual({
        id: 'v3_ch_slack',
        kind: 'slack',
        target: 'https://hooks.slack.com/services/[REDACTED_WEBHOOK]',
        enabled: 0,
      });
      expect(byId.get('v3_ch_discord')).toEqual({
        id: 'v3_ch_discord',
        kind: 'discord',
        target: 'https://discord.com/api/webhooks/[REDACTED_WEBHOOK]',
        enabled: 0,
      });
      expect(byId.get('v3_ch_webhook')).toEqual({
        id: 'v3_ch_webhook',
        kind: 'webhook',
        target: 'https://alerts.example.com/[REDACTED]?[REDACTED]',
        enabled: 0,
      });
      expect(byId.get('v3_ch_http_slack')).toBeUndefined();
      expect(byId.get('v3_ch_http_tg')).toBeUndefined();
      expect(byId.get('v3_ch_tg_raw')?.enabled).toBe(0);
      expect(byId.get('v3_ch_tg_raw')?.target).not.toContain('AAFakeTelegramBotTokenSecret');
      expect(byId.get('v3_ch_plain')).toEqual({
        id: 'v3_ch_plain',
        kind: 'slack',
        target: '#general',
        enabled: 1,
      });
      // Confirm zero plaintext secrets leaked into SQLite targets or warnings
      const allRowText = JSON.stringify(chRows) + JSON.stringify(report.warnings);
      expect(allRowText).not.toContain('FAKEWEBHOOKSECRET');
      expect(allRowText).not.toContain('FakeDiscordWebhookTokenValue');
      expect(allRowText).not.toContain('super-secret-bearer-path-999');
      expect(allRowText).not.toContain('rawSecretQuery');
      expect(allRowText).not.toContain('AAFakeTelegramBotTokenSecret');
      expect(report.warnings.some((w) => w.includes('channels.upsert'))).toBe(true);

      // 2. Protective deny rules preserved; unsafe allow rules still dropped
      const rules = sink.listPermissionRules();
      const ruleById = new Map(rules.map((r) => [r.id, r]));
      expect(ruleById.get('v3_deny_docs')?.pathPrefix).toBe(homeDocsTaxes);
      expect(ruleById.get('v3_deny_ssh')?.pathPrefix).toBe(homeSsh);
      expect(ruleById.get('v3_deny_rel')?.pathPrefix).toBe('secrets');
      expect(ruleById.get('v3_deny_docs_ws')?.workspaceRoot).toBe(homeDocsRepo);
      expect(ruleById.get('v3_deny_docs_ws')?.pathPrefix).toBe('private/keys');
      expect(ruleById.has('v3_allow_docs')).toBe(false);
      expect(ruleById.has('v3_allow_rel')).toBe(false);

      // 3. Direct CLI/API importFromV3 refuses v4/next/active GOODVIBES_HOME directories
      const gvDotDir = join(gvHomeDir, '.goodvibes');
      const v4Dir = join(gvDotDir, 'v4');
      const nextDir = join(gvDotDir, 'next');
      const exactV3Dir = join(gvDotDir, 'v3');
      mkdirSync(v4Dir, { recursive: true });
      mkdirSync(nextDir, { recursive: true });
      mkdirSync(exactV3Dir, { recursive: true });
      expect(() => importFromV3({ sourceDir: v4Dir, sink })).toThrow(/versioned GoodVibes/i);
      expect(() => importFromV3({ sourceDir: nextDir, sink })).toThrow(/versioned GoodVibes/i);
      expect(() => importFromV3({ sourceDir: validWs, sink, activeDataDir: validWs })).toThrow(/active GoodVibes v4/i);
      // Exact `.goodvibes/v3` remains allowed
      const v3Ok = importFromV3({ sourceDir: exactV3Dir, sink });
      expect(v3Ok.sourceDir).toBe(exactV3Dir);
    } finally {
      sink.close();
      rmSync(v3Dir, { recursive: true, force: true });
      rmSync(validWs, { recursive: true, force: true });
      rmSync(gvHomeDir, { recursive: true, force: true });
    }
  });

  test('importFromV3 rejects active v4 data directories (activeDataDir and sink.db dir) and their ancestors as imported projects, allow rules, and watchers', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'gv-v3-active-v4-')));
    const v3Dir = join(root, 'legacy-v3');
    const customParent = join(root, 'custom-root');
    const activeDataDir = join(customParent, 'live-v4-data');
    const activeSubdir = join(activeDataDir, 'nested');
    const dbParent = join(root, 'db-root');
    const dbDir = join(dbParent, 'db-data');
    const safeProject = join(root, 'safe-project');
    mkdirSync(join(v3Dir, 'shared'), { recursive: true });
    mkdirSync(activeSubdir, { recursive: true });
    mkdirSync(dbDir, { recursive: true });
    mkdirSync(safeProject, { recursive: true });

    const sink = new EventSink(join(dbDir, 'goodvibes.db'));
    try {
      writeFileSync(
        join(v3Dir, 'shared', 'projects.json'),
        JSON.stringify([
          { id: 'p_active', name: 'Active V4', rootPath: activeDataDir },
          { id: 'p_active_sub', name: 'Active V4 Sub', rootPath: activeSubdir },
          { id: 'p_active_anc', name: 'Active V4 Ancestor', rootPath: customParent },
          { id: 'p_db_dir', name: 'DB Dir', rootPath: dbDir },
          { id: 'p_db_anc', name: 'DB Ancestor', rootPath: dbParent },
          { id: 'p_safe', name: 'Safe Project', rootPath: safeProject },
        ]),
        'utf8',
      );
      writeFileSync(
        join(v3Dir, 'shared', 'permission-rules.json'),
        JSON.stringify([
          { id: 'r_active_ws', scope: 'workspace', workspaceRoot: activeDataDir, toolName: 'file.write', action: 'allow' },
          { id: 'r_db_anc_ws', scope: 'workspace', workspaceRoot: dbParent, toolName: 'file.write', action: 'allow' },
          { id: 'r_active_prefix', scope: 'global', pathPrefix: activeSubdir, toolName: 'file.read', action: 'allow' },
          { id: 'r_safe', scope: 'workspace', workspaceRoot: safeProject, toolName: 'file.read', action: 'allow' },
        ]),
        'utf8',
      );
      writeFileSync(
        join(v3Dir, 'shared', 'watchers.json'),
        JSON.stringify([
          { id: 'w_active', name: 'Watch Active V4', workspaceRoot: activeDataDir, path: join(activeDataDir, 'secrets.enc'), command: 'echo hi' },
          { id: 'w_db_anc', name: 'Watch DB Anc', workspaceRoot: dbParent, path: join(dbDir, 'goodvibes.db'), command: 'echo hi' },
          { id: 'w_safe', name: 'Watch Safe', workspaceRoot: safeProject, path: join(safeProject, 'src'), command: 'echo hi' },
        ]),
        'utf8',
      );

      const beforeTree = snapshotTree(v3Dir);
      const report = importFromV3({ sourceDir: v3Dir, sink, activeDataDir });

      // Only the unrelated safe project, rule, and watcher are imported
      expect(report.projectsImported).toBe(1);
      expect(sink.listProjects().map((p) => p.path)).toEqual([safeProject]);
      expect(report.permissionRulesImported).toBe(1);
      expect(sink.listPermissionRules().map((r) => r.workspaceRoot)).toEqual([safeProject]);
      expect(report.watchersImported).toBe(1);
      const watcherRows = sink.db
        .query<{ workspace_root: string; path: string }, []>('SELECT workspace_root, path FROM mod_watchers')
        .all();
      expect(watcherRows).toEqual([{ workspace_root: safeProject, path: 'src' }]);

      // v3 source directory remains strictly read-only and untouched
      expect(snapshotTree(v3Dir)).toEqual(beforeTree);
    } finally {
      sink.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('blocks SQLite generated-column amplification & virtual tables, scrubs webhook URLs, prevents cross-session message ID collisions, isolates relative watchers, and rejects v3 symlinks in archive', () => {
    const root = mkdtempSync(join(tmpdir(), 'gv-v3-hardening-r11-'));
    const v3Dir = join(root, 'v3-src');
    const unrelatedV4Proj = join(root, 'preexisting-v4-project');
    const sink = new EventSink(':memory:');
    try {
      mkdirSync(join(v3Dir, 'shared'), { recursive: true });
      mkdirSync(join(v3Dir, 'chats'), { recursive: true });
      mkdirSync(join(v3Dir, 'daemon'), { recursive: true });
      mkdirSync(unrelatedV4Proj, { recursive: true });

      // Pre-existing unrelated v4 project in sink (must NOT be silently bound by relative v3 watchers)
      sink.commit([{
        event: {
          type: 'project.upserted',
          project: {
            id: 'proj_existing_v4',
            name: 'Preexisting V4',
            path: unrelatedV4Proj,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          },
        },
      }]);

      // 1. D4-H14: Craft v3 memory.sqlite with a huge VIRTUAL generated column AND a virtual table
      const memDb = new Database(join(v3Dir, 'shared', 'memory.sqlite'));
      try {
        memDb.exec(`
          CREATE TABLE memory_records (
            id TEXT PRIMARY KEY,
            summary TEXT,
            detail TEXT GENERATED ALWAYS AS (hex(zeroblob(10000000))) VIRTUAL,
            content TEXT
          );
          INSERT INTO memory_records (id, summary, content) VALUES ('m1', 'Safe Title', 'Safe Content');
          CREATE VIRTUAL TABLE knowledge_nodes USING fts5(title, body);
          INSERT INTO knowledge_nodes (title, body) VALUES ('vtab', 'should be skipped');
        `);
      } finally {
        memDb.close();
      }

      // 2. D4-M23: Discord webhook URLs under both webhookUrl key and arbitrary key + protocol-relative & scheme-less channel targets
      const fakeDiscordSecret = 'synthetic_discord_hook_secret_9876543210';
      const fakeDiscordUrl = `https://discord.com/api/webhooks/123456789012345678/${fakeDiscordSecret}`;
      writeFileSync(
        join(v3Dir, 'settings.json'),
        JSON.stringify({
          discord: {
            webhookUrl: fakeDiscordUrl,
            notes: `alert endpoint: ${fakeDiscordUrl}`,
          },
        }),
        'utf8',
      );
      writeFileSync(
        join(v3Dir, 'daemon', 'channels.json'),
        JSON.stringify([
          { id: 'ch_proto_rel', kind: 'discord', label: 'ProtoRel', target: `//discord.com/api/webhooks/123456789012345678/${fakeDiscordSecret}` },
          { id: 'ch_schemeless', kind: 'discord', label: 'SchemeLess', target: `discord.com/api/webhooks/123456789012345678/${fakeDiscordSecret}` },
          { id: 'ch_proto_local', kind: 'discord', label: 'ProtoLocal', target: '//127.0.0.1/api/webhooks/123/abc' },
        ]),
        'utf8',
      );

      // 3. D4-M24: Underscore collision between chats/foo.jsonl (id: bar_1) and chats/foo_bar.jsonl (id: 1)
      writeFileSync(
        join(v3Dir, 'chats', 'foo.jsonl'),
        `${JSON.stringify({ id: 'bar_1', role: 'user', content: 'Message in foo session' })}\n`,
        'utf8',
      );
      writeFileSync(
        join(v3Dir, 'chats', 'foo_bar.jsonl'),
        `${JSON.stringify({ id: '1', role: 'user', content: 'Message in foo_bar session' })}\n`,
        'utf8',
      );

      // 4. D4-L14: Relative watcher without workspaceRoot when v3 has NO imported project must NOT bind to unrelatedV4Proj
      writeFileSync(
        join(v3Dir, 'shared', 'watchers.json'),
        JSON.stringify([{ id: 'w_rel', path: 'src/app.ts', label: 'Rel Watch' }]),
        'utf8',
      );

      const beforeTree = snapshotTree(v3Dir);
      const report = importFromV3({ sourceDir: v3Dir, sink });

      // D4-H14 assertions: memory imported safely from non-generated `content` without evaluating 10MB virtual `detail`, virtual table skipped
      expect(report.memoriesImported).toBe(1);
      expect(report.knowledgeNodesImported).toBe(0);
      expect(report.warnings.some((w) => /virtual table/i.test(w))).toBe(true);
      const memRows = sink.db.query<{ content: string }, []>('SELECT content FROM mod_memories').all();
      expect(memRows).toEqual([{ content: 'Safe Content' }]);

      // D4-M23 assertions: zero plaintext Discord webhook secret in settings or channels; protocol-relative/schemeless disabled & masked; local rejected
      const importedDiscordSetting = sink.getSetting<Record<string, unknown>>('v3.discord', {});
      expect(importedDiscordSetting['webhookUrl']).toBeUndefined();
      expect(JSON.stringify(importedDiscordSetting)).not.toContain(fakeDiscordSecret);
      expect(JSON.stringify(importedDiscordSetting)).toContain('[REDACTED_WEBHOOK]');

      expect(report.channelsImported).toBe(2);
      const chRows = sink.db
        .query<{ id: string; target: string; enabled: number }, []>('SELECT id, target, enabled FROM mod_channel_profiles ORDER BY id ASC')
        .all();
      expect(chRows.length).toBe(2);
      for (const row of chRows) {
        expect(row.enabled).toBe(0);
        expect(row.target).toContain('[REDACTED_WEBHOOK]');
        expect(row.target).not.toContain(fakeDiscordSecret);
      }

      // D4-M24 assertions: both sessions retain their own distinct messages (no cross-session overwrite!)
      expect(report.sessionsImported).toBe(2);
      expect(report.messagesImported).toBe(2);
      expect(sink.getSessionDetail('v3_foo')?.messages.map((m) => m.content)).toEqual(['Message in foo session']);
      expect(sink.getSessionDetail('v3_foo_bar')?.messages.map((m) => m.content)).toEqual(['Message in foo_bar session']);

      // D4-L14 assertions: relative watcher skipped instead of attaching to unrelatedV4Proj
      expect(report.watchersImported).toBe(0);
      expect(report.warnings.some((w) => /no imported v3 project/i.test(w))).toBe(true);

      // D4-L14 assertions: archiveLegacyV3ToSubdir throws on a symlink ending in `v3` instead of silent no-op
      const realTarget = join(root, 'real-dir');
      mkdirSync(realTarget, { recursive: true });
      const symlinkV3 = join(root, 'v3');
      symlinkSync(realTarget, symlinkV3);
      expect(() => archiveLegacyV3ToSubdir(symlinkV3)).toThrow(/symlinked or non-directory root/i);

      // Strictly read-only on v3 sourceDir
      expect(snapshotTree(v3Dir)).toEqual(beforeTree);
    } finally {
      sink.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('rolled-back SQLite transactions do not inflate report counters or poison existingRuleIds (L2)', () => {
    const root = mkdtempSync(join(tmpdir(), 'gv-v3-tx-rollback-'));
    const v3Dir = join(root, 'v3');
    mkdirSync(join(v3Dir, 'shared'), { recursive: true });
    mkdirSync(join(v3Dir, 'tui'), { recursive: true });
    mkdirSync(join(v3Dir, 'daemon', 'calendar'), { recursive: true });
    const sink = new EventSink(':memory:');
    try {
      // Pre-create target tables with real SQLite BEFORE INSERT triggers that abort on the 2nd row,
      // forcing an authentic mid-transaction SQLite rollback after row 1 has already executed.
      sink.db.exec(`
        CREATE TABLE IF NOT EXISTS mod_memories (
          id TEXT PRIMARY KEY,
          scope TEXT NOT NULL,
          scope_id TEXT,
          title TEXT NOT NULL,
          content TEXT NOT NULL,
          tags_json TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE TRIGGER fail_second_memory BEFORE INSERT ON mod_memories
        WHEN NEW.id = 'v3_mem_fail'
        BEGIN
          SELECT RAISE(ABORT, 'simulated mid-tx memory failure');
        END;

        CREATE TABLE IF NOT EXISTS mod_calendar_events (
          id TEXT PRIMARY KEY,
          calendar_id TEXT NOT NULL,
          title TEXT NOT NULL,
          start_ms INTEGER NOT NULL,
          end_ms INTEGER NOT NULL,
          start_iso TEXT NOT NULL,
          end_iso TEXT NOT NULL,
          location TEXT,
          notes TEXT
        );
        CREATE TRIGGER fail_second_calendar BEFORE INSERT ON mod_calendar_events
        WHEN NEW.id = 'v3_cal_fail'
        BEGIN
          SELECT RAISE(ABORT, 'simulated mid-tx calendar failure');
        END;

        CREATE TRIGGER fail_second_rule BEFORE INSERT ON permission_rules
        WHEN NEW.id = 'v3_rule_fail'
        BEGIN
          SELECT RAISE(ABORT, 'simulated mid-tx permission rule failure');
        END;
      `);

      // 1. SQLite memory source with 2 rows: row 1 succeeds in tx, row 2 aborts & rolls back tx
      const memDb = new Database(join(v3Dir, 'shared', 'memory.sqlite'));
      try {
        memDb.exec(`
          CREATE TABLE memory_records (id TEXT PRIMARY KEY, summary TEXT, detail TEXT);
          INSERT INTO memory_records VALUES ('mem_ok', 'First', 'Should roll back');
          INSERT INTO memory_records VALUES ('mem_fail', 'Second', 'Triggers abort');
        `);
      } finally {
        memDb.close();
      }

      // 2. Calendar events JSON with 2 items: item 1 succeeds in tx, item 2 aborts & rolls back tx
      writeFileSync(
        join(v3Dir, 'daemon', 'calendar', 'events.json'),
        JSON.stringify([
          { id: 'cal_ok', title: 'Standup', startIso: '2026-05-01T09:00:00Z', endIso: '2026-05-01T09:30:00Z' },
          { id: 'cal_fail', title: 'Abort Event', startIso: '2026-05-01T10:00:00Z', endIso: '2026-05-01T10:30:00Z' },
        ]),
        'utf8',
      );

      // 3. Permission rules: shared/permission-rules.json inserts rule_shared then aborts on rule_fail;
      //    tui/permission-rules.json then supplies rule_shared cleanly and MUST succeed (proving existingRuleIds was NOT poisoned!).
      writeFileSync(
        join(v3Dir, 'shared', 'permission-rules.json'),
        JSON.stringify([
          { id: 'rule_shared', scope: 'always', toolName: 'read_file', action: 'allow' },
          { id: 'rule_fail', scope: 'always', toolName: 'read_file', action: 'allow' },
        ]),
        'utf8',
      );
      writeFileSync(
        join(v3Dir, 'tui', 'permission-rules.json'),
        JSON.stringify([
          { id: 'rule_shared', scope: 'always', toolName: 'read_file', action: 'allow' },
        ]),
        'utf8',
      );

      const report = importFromV3({ sourceDir: v3Dir, sink });

      // Rolled-back transactions must leave DB empty and report counters at 0
      expect(report.memoriesImported).toBe(0);
      expect(sink.db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM mod_memories').get()?.c).toBe(0);
      expect(report.calendarEventsImported).toBe(0);
      expect(sink.db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM mod_calendar_events').get()?.c).toBe(0);

      // Permission rule from rolled-back shared/ file was NOT added to existingRuleIds, so tui/ imported it cleanly once
      expect(report.permissionRulesImported).toBe(1);
      expect(sink.listPermissionRules().map((r) => r.id)).toEqual(['v3_rule_shared']);

      expect(report.warnings.some((w) => /memory\.sqlite/i.test(w))).toBe(true);
      expect(report.warnings.some((w) => /calendar/i.test(w))).toBe(true);
      expect(report.warnings.some((w) => /shared[\\/]permission-rules\.json/i.test(w))).toBe(true);
    } finally {
      sink.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('archiveLegacyV3ToSubdir never splits a SQLite DB from symlinked sidecars or vice versa', () => {
    const root = mkdtempSync(join(tmpdir(), 'gv-archive-sidecar-split-'));
    const outside = mkdtempSync(join(tmpdir(), 'gv-archive-outside-'));
    try {
      // Case 1: regular base DB + symlinked -wal sidecar -> neither may be moved
      writeFileSync(join(root, 'alpha.sqlite'), 'db-bytes', 'utf8');
      writeFileSync(join(outside, 'alpha-wal'), 'wal-bytes', 'utf8');
      symlinkSync(join(outside, 'alpha-wal'), join(root, 'alpha.sqlite-wal'));

      // Case 2: symlinked base DB + regular -wal & -shm sidecars -> none may be moved
      writeFileSync(join(outside, 'beta-db'), 'db-bytes', 'utf8');
      symlinkSync(join(outside, 'beta-db'), join(root, 'beta.sqlite'));
      writeFileSync(join(root, 'beta.sqlite-wal'), 'wal-bytes', 'utf8');
      writeFileSync(join(root, 'beta.sqlite-shm'), 'shm-bytes', 'utf8');

      // Case 3: regular -wal + symlinked -shm (no base DB) -> neither may be moved
      writeFileSync(join(root, 'gamma.sqlite-wal'), 'wal-bytes', 'utf8');
      writeFileSync(join(outside, 'gamma-shm'), 'shm-bytes', 'utf8');
      symlinkSync(join(outside, 'gamma-shm'), join(root, 'gamma.sqlite-shm'));

      // Case 4: healthy regular DB + regular -wal -> moved together atomically
      writeFileSync(join(root, 'healthy.sqlite'), 'ok-db', 'utf8');
      writeFileSync(join(root, 'healthy.sqlite-wal'), 'ok-wal', 'utf8');

      const res = archiveLegacyV3ToSubdir(root);
      expect([...res.archivedEntries].sort()).toEqual(['healthy.sqlite', 'healthy.sqlite-wal']);
      expect(existsSync(join(root, 'v3', 'healthy.sqlite'))).toBe(true);
      expect(existsSync(join(root, 'v3', 'healthy.sqlite-wal'))).toBe(true);

      // Split-risk DBs and sidecars must all remain untouched in root
      expect(existsSync(join(root, 'alpha.sqlite'))).toBe(true);
      expect(existsSync(join(root, 'v3', 'alpha.sqlite'))).toBe(false);
      expect(existsSync(join(root, 'beta.sqlite-wal'))).toBe(true);
      expect(existsSync(join(root, 'beta.sqlite-shm'))).toBe(true);
      expect(existsSync(join(root, 'v3', 'beta.sqlite-wal'))).toBe(false);
      expect(existsSync(join(root, 'gamma.sqlite-wal'))).toBe(true);
      expect(existsSync(join(root, 'v3', 'gamma.sqlite-wal'))).toBe(false);
      expect(res.skippedEntries).toContain('alpha.sqlite');
      expect(res.skippedEntries).toContain('beta.sqlite-wal');
      expect(res.skippedEntries).toContain('gamma.sqlite-wal');
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test('importFromV3 validates 5-field POSIX cron syntax, calendar reachability, and redacts invalid cron warnings', () => {
    const root = mkdtempSync(join(tmpdir(), 'gv-import-cron-val-'));
    const v3Dir = join(root, 'v3');
    mkdirSync(join(v3Dir, 'daemon'), { recursive: true });
    const sink = new EventSink(':memory:');
    try {
      const secretTok = ['ghp', '_1234567890abcdef1234567890abcdef1234'].join('');
      writeFileSync(
        join(v3Dir, 'daemon', 'automation-jobs.json'),
        JSON.stringify([
          { id: 'ok_numeric', name: 'Numeric Cron', cron: '*/15 9-17 * * 1-5', prompt: 'Check status' },
          { id: 'ok_named', name: 'Named Cron', cron: '30   9 1 JAN,DEC FRI-SUN', prompt: 'Monthly check' },
          { id: 'bad_tokens', name: 'Garbage Cron', cron: 'foo bar baz qux quux', prompt: 'Should skip' },
          { id: 'bad_range', name: 'Out of Range', cron: '99 25 * * *', prompt: 'Should skip' },
          { id: 'bad_date', name: 'Feb 31', cron: '0 0 31 2 *', prompt: 'Never fires' },
          { id: 'bad_secret', name: 'Secret Cron', cron: `0 9 ${secretTok} * *`, prompt: 'Should redact warning' },
        ]),
        'utf8',
      );

      const report = importFromV3({ sourceDir: v3Dir, sink });
      expect(report.schedulesImported).toBe(2);
      const rows = sink.db
        .query<{ id: string; cron: string }, []>('SELECT id, cron FROM mod_schedules ORDER BY id')
        .all();
      expect(rows).toEqual([
        { id: 'v3_ok_named', cron: '30 9 1 JAN,DEC FRI-SUN' },
        { id: 'v3_ok_numeric', cron: '*/15 9-17 * * 1-5' },
      ]);
      expect(report.warnings.length).toBeGreaterThanOrEqual(4);
      expect(report.warnings.join('\n')).not.toContain(secretTok);
    } finally {
      sink.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('archiveLegacyV3ToSubdir preserves custom v4 dirs containing owner.writer.sqlite/owner.json/decisions.db, and re-import is idempotent on branched sessions', () => {
    const root = mkdtempSync(join(tmpdir(), 'gv-import-v4-markers-'));
    const sink = new EventSink(':memory:');
    try {
      // 1. Custom-named v4 directories containing owner.writer.sqlite, owner.json, or decisions.db MUST be preserved
      mkdirSync(join(root, 'custom-lock-dir'), { recursive: true });
      writeFileSync(join(root, 'custom-lock-dir', 'owner.writer.sqlite'), 'lock', 'utf8');
      mkdirSync(join(root, 'custom-owner-dir'), { recursive: true });
      writeFileSync(join(root, 'custom-owner-dir', 'owner.json'), '{"pid":1}', 'utf8');
      mkdirSync(join(root, 'custom-decisions-dir'), { recursive: true });
      writeFileSync(join(root, 'custom-decisions-dir', 'decisions.db'), 'dec', 'utf8');
      writeFileSync(join(root, 'legacy-v3.json'), '{"ok":true}', 'utf8');

      const archiveRes = archiveLegacyV3ToSubdir(root);
      expect(archiveRes.archivedEntries).toEqual(['legacy-v3.json']);
      expect(existsSync(join(root, 'custom-lock-dir', 'owner.writer.sqlite'))).toBe(true);
      expect(existsSync(join(root, 'custom-owner-dir', 'owner.json'))).toBe(true);
      expect(existsSync(join(root, 'custom-decisions-dir', 'decisions.db'))).toBe(true);

      // 2. Re-importing a v3 session that was subsequently branched in v4 MUST be 100% idempotent
      const v3Dir = join(root, 'v3-branch-src');
      mkdirSync(join(v3Dir, 'tui', 'sessions'), { recursive: true });
      writeFileSync(
        join(v3Dir, 'tui', 'sessions', 'conv1.jsonl'),
        [
          JSON.stringify({ id: 'm_a', role: 'user', content: 'Prompt 1', ts: 1000 }),
          JSON.stringify({ id: 'm_b', role: 'assistant', content: 'Answer 1', ts: 2000 }),
        ].join('\n') + '\n',
        'utf8',
      );

      const first = importFromV3({ sourceDir: v3Dir, sink });
      expect(first.sessionsImported).toBe(1);
      expect(first.messagesImported).toBe(2);

      // Branch the imported session in v4 so `m_b` is NOT on the active leaf chain!
      const importedMsgs = sink.listMessages('v3_conv1');
      const firstMsgId = importedMsgs[0]!.id;
      sink.commit([{
        event: {
          type: 'message.upserted',
          message: {
            id: 'm_alt_branch',
            sessionId: 'v3_conv1',
            parentId: firstMsgId,
            branchId: 'alt',
            role: 'assistant',
            content: 'Alt branch reply',
            deliveryState: 'sent',
            createdAt: 3000,
            updatedAt: 3000,
          },
        },
      }]);
      sink.switchSessionBranch('v3_conv1', 'm_alt_branch');
      // Confirm active branch hides `m_b`
      expect(sink.listMessages('v3_conv1').map((m) => m.id)).not.toContain(importedMsgs[1]!.id);

      // Re-running importFromV3 MUST detect `m_b` across all branches and import 0 duplicates!
      const second = importFromV3({ sourceDir: v3Dir, sink });
      expect(second.sessionsImported).toBe(0);
      expect(second.messagesImported).toBe(0);
    } finally {
      sink.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
