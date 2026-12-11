import { Database } from 'bun:sqlite';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import type { EventSink } from '@goodvibes/kernel';
import { redactLocalText } from '@goodvibes/redaction';

export interface ImportV3Options {
  /** Source v3 directory (defaults to `~/.goodvibes`). Read-only — NEVER mutated. */
  readonly sourceDir?: string | undefined;
  /** Target v4 EventSink (`~/.goodvibes/next/goodvibes.db`). */
  readonly sink: EventSink;
}

export interface ImportV3Report {
  readonly sourceDir: string;
  readonly settingsImported: number;
  readonly projectsImported: number;
  readonly sessionsImported: number;
  readonly messagesImported: number;
  readonly memoriesImported: number;
  readonly calendarEventsImported: number;
  readonly warnings: readonly string[];
}

function readJsonSafe(path: string): Record<string, unknown> | null {
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

const SENSITIVE_SETTING_RE = /(?:secret|token|api[_-]?key|key$|password|passwd|credential|auth|private[_-]?key|cookie|bearer)/i;

function sanitizeSettingValue(val: unknown): unknown {
  if (typeof val === 'string') return redactLocalText(val);
  if (Array.isArray(val)) return val.map(sanitizeSettingValue);
  if (val && typeof val === 'object') {
    const clean: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (SENSITIVE_SETTING_RE.test(k)) continue;
      clean[k] = sanitizeSettingValue(v);
    }
    return clean;
  }
  return val;
}

/**
 * Explicit, strictly read-only, one-way migrator from GoodVibes v3 (`~/.goodvibes/`)
 * into GoodVibes v4 (`~/.goodvibes/next/goodvibes.db`).
 * Supports BOTH real v3 multi-tier disk layout (`daemon/settings.json`, `shared/settings.json`,
 * `tui/settings.json`, `agent/settings.json`, `companion-chat/sessions/*.jsonl`,
 * `tui/sessions/*.jsonl`, `agent/sessions/*.jsonl`, `shared/memory.sqlite`,
 * `daemon/calendar/events.json`) AND flat legacy fixture layouts.
 * NEVER modifies or deletes any file in the v3 directory.
 */
export function importFromV3(options: ImportV3Options): ImportV3Report {
  const sourceDir = options.sourceDir ?? join(homedir(), '.goodvibes');
  const warnings: string[] = [];
  let settingsImported = 0;
  let projectsImported = 0;
  let sessionsImported = 0;
  let messagesImported = 0;
  let memoriesImported = 0;
  let calendarEventsImported = 0;

  if (!existsSync(sourceDir)) {
    return {
      sourceDir,
      settingsImported: 0,
      projectsImported: 0,
      sessionsImported: 0,
      messagesImported: 0,
      memoriesImported: 0,
      calendarEventsImported: 0,
      warnings: [`v3 directory does not exist: ${sourceDir}`],
    };
  }

  // 1. Settings across real v3 tiers AND flat settings.json/config.json — map known v4 keys cleanly
  const settingPaths = [
    'settings.json',
    'config.json',
    join('shared', 'settings.json'),
    join('daemon', 'settings.json'),
    join('tui', 'settings.json'),
    join('agent', 'settings.json'),
  ];
  for (const rel of settingPaths) {
    const cfg = readJsonSafe(join(sourceDir, rel));
    if (!cfg) continue;
    for (const [k, v] of Object.entries(cfg)) {
      if (SENSITIVE_SETTING_RE.test(k)) continue;
      const safeVal = sanitizeSettingValue(v);
      options.sink.setSetting(`v3.${k}`, safeVal);
      // Map well-known v3 settings directly into live v4 settings keys
      if (k === 'permissions' && safeVal && typeof safeVal === 'object') {
        const mode = (safeVal as Record<string, unknown>)['mode'];
        if (typeof mode === 'string' && ['ask', 'jev-decides', 'plan', 'just-vibes', 'yolo'].includes(mode)) {
          options.sink.setSetting('permissions.mode', mode);
        }
      }
      if (k === 'theme' && typeof safeVal === 'string') {
        options.sink.setSetting('ui.theme', safeVal);
      }
      settingsImported += 1;
    }
  }

  // 2. Workspaces / projects
  const existingByPath = new Map(options.sink.listProjects().map((p) => [p.path, p.id]));
  const importedProjectIds = new Map<string, string>();
  const projectPaths = [
    'projects.json',
    'workspaces.json',
    join('shared', 'workspaces.json'),
    join('daemon', 'workspaces.json'),
  ];
  for (const rel of projectPaths) {
    const full = join(sourceDir, rel);
    if (!existsSync(full)) continue;
    try {
      const parsed = JSON.parse(readFileSync(full, 'utf8')) as unknown;
      const list = Array.isArray(parsed)
        ? parsed
        : (parsed && typeof parsed === 'object' && Array.isArray((parsed as { projects?: unknown[] }).projects))
          ? (parsed as { projects: unknown[] }).projects
          : (parsed && typeof parsed === 'object' && Array.isArray((parsed as { workspaces?: unknown[] }).workspaces))
            ? (parsed as { workspaces: unknown[] }).workspaces
            : [];
      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const r = item as Record<string, unknown>;
        const rootPath = typeof r['rootPath'] === 'string' ? r['rootPath'] : typeof r['path'] === 'string' ? r['path'] : undefined;
        if (!rootPath) continue;
        const id = existingByPath.get(rootPath) ?? (typeof r['id'] === 'string' ? r['id'] : `proj_v3_${projectsImported + 1}`);
        const label = typeof r['name'] === 'string' ? redactLocalText(r['name']) : basename(rootPath);
        const now = Date.now();
        options.sink.commit([{
          event: {
            type: 'project.upserted',
            project: {
              id,
              name: label,
              path: rootPath,
              createdAt: typeof r['createdAt'] === 'number' ? r['createdAt'] : now,
              updatedAt: now,
            },
          },
        }]);
        existingByPath.set(rootPath, id);
        importedProjectIds.set(rootPath, id);
        projectsImported += 1;
      }
    } catch (err) {
      warnings.push(`Could not parse ${rel}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 3. Sessions & Companion Chats (supports both real v3 `{ m: { role, content } }` envelopes and flat `{ role, content }`)
  const chatDirs = [
    'chats',
    'sessions',
    join('companion-chat', 'sessions'),
    join('tui', 'sessions'),
    join('agent', 'sessions'),
  ];
  const seenSessions = new Set<string>();
  for (const sub of chatDirs) {
    const dir = join(sourceDir, sub);
    if (!existsSync(dir)) continue;
    let files: string[];
    try {
      files = readdirSync(dir).filter((f) => f.endsWith('.jsonl'));
    } catch {
      continue;
    }
    for (const file of files) {
      const stem = basename(file, '.jsonl');
      const sessionId = `v3_${stem}`;
      if (seenSessions.has(sessionId)) continue;
      const meta = readJsonSafe(join(dir, `${stem}.meta.json`));
      const metaTitle = typeof meta?.['title'] === 'string' ? redactLocalText(meta['title']) : `Imported: ${stem}`;
      const rawLines = readFileSync(join(dir, file), 'utf8').split('\n').filter((l) => l.trim());
      if (rawLines.length === 0) continue;
      let created = false;
      for (const line of rawLines) {
        try {
          const parsedRow = JSON.parse(line) as Record<string, unknown>;
          const row = (parsedRow['m'] && typeof parsedRow['m'] === 'object' ? parsedRow['m'] : parsedRow) as Record<string, unknown>;
          const role = row['role'] === 'user' || row['role'] === 'assistant' || row['role'] === 'system'
            ? row['role']
            : undefined;
          const rawContent = typeof row['content'] === 'string' ? row['content'] : typeof row['text'] === 'string' ? row['text'] : undefined;
          if (!role || !rawContent) continue;
          const content = redactLocalText(rawContent);
          const now = Date.now();
          if (!created) {
            let firstProject = importedProjectIds.values().next().value;
            if (!firstProject) {
              firstProject = existingByPath.get(sourceDir) ?? 'proj_v3_default';
              options.sink.commit([{
                event: {
                  type: 'project.upserted',
                  project: { id: firstProject, name: 'Imported v3', path: sourceDir, createdAt: now, updatedAt: now },
                },
              }]);
              existingByPath.set(sourceDir, firstProject);
              importedProjectIds.set(sourceDir, firstProject);
            }
            options.sink.commit([{
              event: {
                type: 'session.created',
                session: {
                  id: sessionId,
                  projectId: firstProject,
                  title: metaTitle,
                  driverId: 'native',
                  status: 'idle',
                  activeTurnId: null,
                  createdAt: now,
                  updatedAt: now,
                },
              },
            }]);
            seenSessions.add(sessionId);
            sessionsImported += 1;
            created = true;
          }
          const createdAt = typeof row['createdAt'] === 'number' ? row['createdAt'] : now;
          options.sink.commit([{
            event: {
              type: 'message.upserted',
              message: {
                id: typeof row['id'] === 'string' ? row['id'] : `msg_${sessionId}_${messagesImported + 1}`,
                sessionId,
                role,
                content,
                deliveryState: 'sent',
                createdAt,
                updatedAt: createdAt,
              },
            },
          }]);
          messagesImported += 1;
        } catch {
          warnings.push(`Skipped malformed JSONL line in ${file}`);
        }
      }
    }
  }

  // 4. Read-only import of v3 memories (`shared/memory.sqlite`) into v4 `mod_memories`
  const v3MemoryDb = join(sourceDir, 'shared', 'memory.sqlite');
  if (existsSync(v3MemoryDb)) {
    let memDb: Database | null = null;
    try {
      memDb = new Database(v3MemoryDb, { readonly: true });
      const tables = memDb.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table'").all().map((t) => t.name);
      const targetTable = tables.find((t) => t === 'memories' || t === 'memory_records');
      if (targetTable) {
        // Match exact `mod-memory` schema: (id, scope, scope_id, title, content, tags_json, updated_at)
        options.sink.db.exec(`
          CREATE TABLE IF NOT EXISTS mod_memories (
            id TEXT PRIMARY KEY,
            scope TEXT NOT NULL,
            scope_id TEXT,
            title TEXT NOT NULL,
            content TEXT NOT NULL,
            tags_json TEXT NOT NULL,
            updated_at INTEGER NOT NULL
          );
        `);
        const rows = memDb.query<Record<string, unknown>, []>(`SELECT * FROM "${targetTable}" LIMIT 1000`).all();
        const insert = options.sink.db.query(
          'INSERT OR IGNORE INTO mod_memories (id, scope, scope_id, title, content, tags_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        );
        for (const r of rows) {
          const text = typeof r['content'] === 'string' ? r['content'] : typeof r['body'] === 'string' ? r['body'] : '';
          if (!text.trim()) continue;
          const id = typeof r['id'] === 'string' ? `v3_${r['id']}` : `v3_mem_${memoriesImported + 1}`;
          const rawTitle = typeof r['title'] === 'string' && r['title'].trim()
            ? r['title'].trim()
            : text.trim().split('\n')[0]!.slice(0, 80);
          const now = Date.now();
          insert.run(id, 'global', null, redactLocalText(rawTitle), redactLocalText(text), '["v3-import"]', now);
          memoriesImported += 1;
        }
      }
    } catch (err) {
      warnings.push(`Could not import v3 memory.sqlite: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      memDb?.close();
    }
  }

  // 5. Read-only import of v3 calendar events (`daemon/calendar/events.json`)
  const v3CalPath = join(sourceDir, 'daemon', 'calendar', 'events.json');
  if (existsSync(v3CalPath)) {
    try {
      const parsed = JSON.parse(readFileSync(v3CalPath, 'utf8')) as unknown;
      const list = Array.isArray(parsed) ? parsed : [];
      if (list.length > 0) {
        // Match exact `mod-calendar` schema: (id, calendar_id, title, start_ms, end_ms, start_iso, end_iso, location, notes)
        options.sink.db.exec(`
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
        `);
        const insert = options.sink.db.query(
          'INSERT OR IGNORE INTO mod_calendar_events (id, calendar_id, title, start_ms, end_ms, start_iso, end_iso, location, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        );
        for (const item of list) {
          if (!item || typeof item !== 'object') continue;
          const r = item as Record<string, unknown>;
          const title = typeof r['title'] === 'string' ? redactLocalText(r['title']) : '';
          const startIso = typeof r['startIso'] === 'string' ? r['startIso'] : typeof r['start'] === 'string' ? r['start'] : '';
          const endIso = typeof r['endIso'] === 'string' ? r['endIso'] : typeof r['end'] === 'string' ? r['end'] : '';
          const startMs = Date.parse(startIso);
          const endMs = Date.parse(endIso);
          if (!title || !Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) continue;
          const id = typeof r['id'] === 'string' ? `v3_${r['id']}` : `v3_cal_${calendarEventsImported + 1}`;
          insert.run(id, 'primary', title, startMs, endMs, new Date(startMs).toISOString(), new Date(endMs).toISOString(), null, null);
          calendarEventsImported += 1;
        }
      }
    } catch (err) {
      warnings.push(`Could not import v3 calendar events: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return {
    sourceDir,
    settingsImported,
    projectsImported,
    sessionsImported,
    messagesImported,
    memoriesImported,
    calendarEventsImported,
    warnings,
  };
}
