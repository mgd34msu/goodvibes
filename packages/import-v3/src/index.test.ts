import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventSink } from '@goodvibes/kernel';
import { importFromV3 } from './index.ts';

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

      // Source v3 files remain 100% untouched
      expect(readFileSync(join(v3Dir, 'companion-chat', 'sessions', 'c1.jsonl'), 'utf8')).toBe(chatRaw);
    } finally {
      sink.close();
      rmSync(v3Dir, { recursive: true, force: true });
    }
  });
});
