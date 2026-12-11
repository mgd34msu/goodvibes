import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative } from 'node:path';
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
  readonly permissionRulesImported: number;
  readonly knowledgeNodesImported: number;
  readonly knowledgeEdgesImported: number;
  readonly skillsImported: number;
  readonly templatesImported: number;
  readonly bookmarksImported: number;
  readonly schedulesImported: number;
  readonly workflowsImported: number;
  readonly occasionsImported: number;
  readonly watchersImported: number;
  readonly channelsImported: number;
  readonly ownerProfileImported: boolean;
  readonly warnings: readonly string[];
}

const SENSITIVE_SETTING_RE = /(?:secret|token|api[_-]?key|key$|password|passwd|credential|auth|private[_-]?key|cookie|bearer)/i;
const SENSITIVE_QUERY_PARAM_RE = /(?:token|api[_-]?key|key|secret|password|passwd|auth|access[_-]?token|session|sig|signature)/i;
const VALID_OCCASION_KINDS = new Set(['birthday', 'anniversary', 'holiday', 'other']);
const VALID_CHANNEL_KINDS = new Set(['telegram', 'slack', 'discord', 'webhook']);
const MAX_DAYS_PER_MONTH = [0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

function deterministicId(prefix: string, seed: string): string {
  const hash = createHash('sha256').update(seed).digest('hex').slice(0, 12);
  return `v3_${prefix}_${hash}`;
}

function readJsonRecordSafe(path: string): Record<string, unknown> | null {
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

function extractArrayFromJson(parsed: unknown, keys: readonly string[]): unknown[] {
  if (Array.isArray(parsed)) return parsed;
  if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    for (const k of keys) {
      if (Array.isArray(obj[k])) return obj[k] as unknown[];
    }
  }
  return [];
}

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

function isPrivateOrMetadataHost(rawHost: string): boolean {
  const h = rawHost.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (
    !h
    || h === 'localhost'
    || h.endsWith('.localhost')
    || h.endsWith('.local')
    || h.endsWith('.internal')
    || h === 'metadata'
    || h === 'metadata.google.internal'
    || h === 'metadata.goog'
  ) {
    return true;
  }
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (v4) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    const c = Number(v4[3]);
    if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 192 && b === 0 && c === 0) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (h.includes(':')) {
    const norm = h.replace(/%.+$/, '');
    if (
      norm === '::'
      || norm === '::1'
      || norm.startsWith('::ffff:')
      || norm.startsWith('64:ff9b:')
      || norm.startsWith('2002:')
      || norm.startsWith('100::')
      || /^2001:0?(?::|$)/i.test(norm)
      || norm.startsWith('fc')
      || norm.startsWith('fd')
      || /^fe[89a-f][0-9a-f]:/i.test(norm)
      || norm.startsWith('ff')
      || norm.includes(':5efe:')
      || norm.includes('a9fe:')
      || norm.includes('6464:64c8')
      || norm.includes('169.254.')
      || /^::[0-9a-f]{1,4}(?::[0-9a-f]{1,4})?$/i.test(norm)
    ) {
      return true;
    }
  }
  return false;
}

function sanitizeHttpUrl(rawUrl: string, blockPrivateHosts = false): string | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    parsed.username = '';
    parsed.password = '';
    if (blockPrivateHosts && isPrivateOrMetadataHost(parsed.hostname)) {
      return null;
    }
    for (const [k] of [...parsed.searchParams.entries()]) {
      if (SENSITIVE_QUERY_PARAM_RE.test(k)) {
        parsed.searchParams.set(k, '[REDACTED]');
      }
    }
    return redactLocalText(parsed.toString());
  } catch {
    return null;
  }
}

function normalizeV3PermissionMode(raw: string): string | undefined {
  const m = raw.trim().toLowerCase();
  if (m === 'ask-me' || m === 'ask') return 'ask';
  if (m === 'auto' || m === 'just-vibes') return 'just-vibes';
  if (m === 'jev-decides' || m === 'plan' || m === 'yolo') return m;
  return undefined;
}

function slugify(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64) || 'item';
}

function parseMarkdownFrontmatter(raw: string): { readonly meta: Record<string, string>; readonly body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
  if (!match) return { meta: {}, body: raw.trim() };
  const meta: Record<string, string> = {};
  for (const line of match[1]!.split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const val = line.slice(idx + 1).trim().replace(/^["']|["']$/g, '');
    if (key && val) meta[key] = val;
  }
  return { meta, body: match[2]!.trim() };
}

/**
 * Explicit, strictly read-only, one-way migrator from GoodVibes v3 (`~/.goodvibes/`)
 * into GoodVibes v4 (`~/.goodvibes/next/goodvibes.db`).
 * Supports BOTH real v3 multi-tier disk layouts (`shared/workspace-registrations.json`,
 * `shared/permission-rules.json`, `shared/memory.sqlite` `memory_records` + knowledge graph,
 * `daemon/calendar/events.json` `{ version, events }`, `daemon/owner-profile.md`,
 * `skills/<name>/SKILL.md`, `templates/<name>.md`, `bookmarks/<name>.txt`, `daemon/schedules/jobs.json`,
 * `agent/routines/routines.json`, `daemon/occasions-state.json`, `shared/watchers.json`,
 * `agent/notes/notes.json`, `daemon/channels.json`, `companion-chat/sessions/*.jsonl`,
 * `tui/sessions/*.jsonl`, `agent/sessions/*.jsonl`) AND flat legacy fixture layouts.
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
  let permissionRulesImported = 0;
  let knowledgeNodesImported = 0;
  let knowledgeEdgesImported = 0;
  let skillsImported = 0;
  let templatesImported = 0;
  let bookmarksImported = 0;
  let schedulesImported = 0;
  let workflowsImported = 0;
  let occasionsImported = 0;
  let watchersImported = 0;
  let channelsImported = 0;
  let ownerProfileImported = false;

  if (!existsSync(sourceDir)) {
    return {
      sourceDir,
      settingsImported,
      projectsImported,
      sessionsImported,
      messagesImported,
      memoriesImported,
      calendarEventsImported,
      permissionRulesImported,
      knowledgeNodesImported,
      knowledgeEdgesImported,
      skillsImported,
      templatesImported,
      bookmarksImported,
      schedulesImported,
      workflowsImported,
      occasionsImported,
      watchersImported,
      channelsImported,
      ownerProfileImported,
      warnings: [`v3 directory does not exist: ${sourceDir}`],
    };
  }

  // Warn explicitly if v3 encrypted secrets exist (never auto-decrypted across major versions)
  for (const rel of [join('daemon', 'secrets.enc'), join('shared', 'secrets.enc'), 'secrets.enc']) {
    if (existsSync(join(sourceDir, rel))) {
      warnings.push(
        `Detected v3 encrypted secrets (${rel}); secrets are intentionally not auto-migrated across versions. Re-add API keys via "goodvibes secret set <KEY>" or WebUI Settings.`,
      );
      break;
    }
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
    const cfg = readJsonRecordSafe(join(sourceDir, rel));
    if (!cfg) continue;
    for (const [k, v] of Object.entries(cfg)) {
      if (SENSITIVE_SETTING_RE.test(k)) continue;
      const safeVal = sanitizeSettingValue(v);
      options.sink.setSetting(`v3.${k}`, safeVal);
      if (k === 'permissions' && safeVal && typeof safeVal === 'object') {
        const rawMode = (safeVal as Record<string, unknown>)['mode'];
        if (typeof rawMode === 'string') {
          const normalized = normalizeV3PermissionMode(rawMode);
          if (normalized) options.sink.setSetting('permissions.mode', normalized);
        }
      }
      if (k === 'theme' && typeof safeVal === 'string') {
        options.sink.setSetting('ui.theme', safeVal);
        options.sink.setSetting('display.theme', safeVal);
      }
      if (k === 'display' && safeVal && typeof safeVal === 'object') {
        const dTheme = (safeVal as Record<string, unknown>)['theme'];
        if (typeof dTheme === 'string') {
          options.sink.setSetting('ui.theme', dTheme);
          options.sink.setSetting('display.theme', dTheme);
        }
      }
      settingsImported += 1;
    }
  }

  // 2. Workspaces / projects (includes real v3 `shared/workspace-registrations.json`)
  const existingByPath = new Map(options.sink.listProjects().map((p) => [p.path, p.id]));
  const importedProjectIds = new Map<string, string>();
  const projectPaths = [
    'projects.json',
    'workspaces.json',
    join('shared', 'workspace-registrations.json'),
    join('shared', 'workspaces.json'),
    join('daemon', 'workspaces.json'),
  ];
  for (const rel of projectPaths) {
    const full = join(sourceDir, rel);
    if (!existsSync(full)) continue;
    try {
      const parsed = JSON.parse(readFileSync(full, 'utf8')) as unknown;
      const list = extractArrayFromJson(parsed, ['registrations', 'workspaces', 'projects']);
      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const r = item as Record<string, unknown>;
        const rootPath = typeof r['rootPath'] === 'string'
          ? r['rootPath']
          : typeof r['path'] === 'string'
            ? r['path']
            : typeof r['cwd'] === 'string'
              ? r['cwd']
              : undefined;
        if (!rootPath) continue;
        const id = existingByPath.get(rootPath)
          ?? (typeof r['id'] === 'string' && r['id'].trim() ? r['id'].trim() : deterministicId('proj', rootPath));
        const label = typeof r['name'] === 'string'
          ? redactLocalText(r['name'])
          : typeof r['label'] === 'string'
            ? redactLocalText(r['label'])
            : basename(rootPath);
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

  // 3. Sessions & Companion Chats (namespaces explicit IDs per-session & deduplicates append-only edits)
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
      files = readdirSync(dir).filter((f) => f.endsWith('.jsonl')).sort();
    } catch {
      continue;
    }
    for (const file of files) {
      const stem = basename(file, '.jsonl');
      const sessionId = `v3_${stem}`;
      if (seenSessions.has(sessionId)) continue;
      const meta = readJsonRecordSafe(join(dir, `${stem}.meta.json`));
      const metaTitle = typeof meta?.['title'] === 'string' ? redactLocalText(meta['title']) : `Imported: ${stem}`;
      const rawLines = readFileSync(join(dir, file), 'utf8').split('\n').filter((l) => l.trim());
      if (rawLines.length === 0) continue;

      const dedupedMessages = new Map<string, {
        readonly id: string;
        readonly role: 'user' | 'assistant' | 'system';
        readonly content: string;
        readonly createdAt: number;
      }>();
      let seqIdx = 0;
      for (const line of rawLines) {
        try {
          const parsedRow = JSON.parse(line) as Record<string, unknown>;
          const row = (parsedRow['m'] && typeof parsedRow['m'] === 'object' ? parsedRow['m'] : parsedRow) as Record<string, unknown>;
          const role = row['role'] === 'user' || row['role'] === 'assistant' || row['role'] === 'system'
            ? row['role']
            : undefined;
          const rawContent = typeof row['content'] === 'string' ? row['content'] : typeof row['text'] === 'string' ? row['text'] : undefined;
          if (!role || !rawContent) continue;
          seqIdx += 1;
          // Namespace explicit v3 IDs with `sessionId` so two sessions (or existing v4 messages) NEVER clobber each other
          const msgId = typeof row['id'] === 'string' && row['id'].trim()
            ? `${sessionId}_${row['id'].trim()}`
            : `msg_${sessionId}_${seqIdx}`;
          const createdAt = typeof row['createdAt'] === 'number'
            ? row['createdAt']
            : typeof parsedRow['ts'] === 'number'
              ? parsedRow['ts']
              : Date.now();
          dedupedMessages.set(msgId, {
            id: msgId,
            role,
            content: redactLocalText(rawContent),
            createdAt,
          });
        } catch {
          warnings.push(`Skipped malformed JSONL line in ${file}`);
        }
      }
      if (dedupedMessages.size === 0) continue;

      const now = Date.now();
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

      for (const msg of dedupedMessages.values()) {
        options.sink.commit([{
          event: {
            type: 'message.upserted',
            message: {
              id: msg.id,
              sessionId,
              role: msg.role,
              content: msg.content,
              deliveryState: 'sent',
              createdAt: msg.createdAt,
              updatedAt: msg.createdAt,
            },
          },
        }]);
        messagesImported += 1;
      }
    }
  }

  // 4. Read-only import of v3 memories & knowledge graph (`shared/memory.sqlite` + `shared/knowledge.sqlite`)
  const ensureMemoryTable = (): void => {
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
  };
  const ensureKnowledgeTables = (): void => {
    options.sink.db.exec(`
      CREATE TABLE IF NOT EXISTS mod_knowledge_nodes (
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
      CREATE TABLE IF NOT EXISTS mod_knowledge_edges (
        id TEXT PRIMARY KEY,
        from_id TEXT NOT NULL REFERENCES mod_knowledge_nodes(id) ON DELETE CASCADE,
        to_id TEXT NOT NULL REFERENCES mod_knowledge_nodes(id) ON DELETE CASCADE,
        relation TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
  };

  for (const sqliteRel of [join('shared', 'memory.sqlite'), join('shared', 'knowledge.sqlite')]) {
    const dbFile = join(sourceDir, sqliteRel);
    if (!existsSync(dbFile)) continue;
    let srcDb: Database | null = null;
    try {
      srcDb = new Database(dbFile, { readonly: true });
      const tables = new Set(
        srcDb.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table'").all().map((t) => t.name),
      );

      // 4a. Memories (`memory_records` uses `summary`/`detail`; maps v3 `workspace` scope -> v4 `project`)
      const memTable = tables.has('memory_records') ? 'memory_records' : tables.has('memories') ? 'memories' : undefined;
      if (memTable) {
        ensureMemoryTable();
        const rows = srcDb.query<Record<string, unknown>, []>(`SELECT * FROM "${memTable}"`).all();
        const insert = options.sink.db.query(
          'INSERT OR IGNORE INTO mod_memories (id, scope, scope_id, title, content, tags_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        );
        for (let idx = 0; idx < rows.length; idx += 1) {
          const r = rows[idx]!;
          const detail = typeof r['detail'] === 'string' && r['detail'].trim()
            ? r['detail'].trim()
            : typeof r['content'] === 'string' && r['content'].trim()
              ? r['content'].trim()
              : typeof r['body'] === 'string' && r['body'].trim()
                ? r['body'].trim()
                : typeof r['summary'] === 'string' && r['summary'].trim()
                  ? r['summary'].trim()
                  : '';
          if (!detail) continue;
          const rawTitle = typeof r['summary'] === 'string' && r['summary'].trim()
            ? r['summary'].trim()
            : typeof r['title'] === 'string' && r['title'].trim()
              ? r['title'].trim()
              : detail.split('\n')[0]!.slice(0, 80);
          const id = typeof r['id'] === 'string' && r['id'].trim()
            ? `v3_${r['id'].trim()}`
            : deterministicId('mem', `${sqliteRel}:${idx}:${rawTitle}:${detail}`);
          const rawScope = typeof r['scope'] === 'string' ? r['scope'].trim().toLowerCase() : 'global';
          const scope = rawScope === 'workspace' || rawScope === 'project'
            ? 'project'
            : rawScope === 'session'
              ? 'session'
              : 'global';
          const scopeId = typeof r['scope_id'] === 'string'
            ? r['scope_id']
            : typeof r['scopeId'] === 'string'
              ? r['scopeId']
              : null;
          let tags: string[] = ['v3-import'];
          const rawTags = r['tags_json'] ?? r['tags'];
          if (typeof rawTags === 'string') {
            try {
              const parsedTags = JSON.parse(rawTags) as unknown;
              if (Array.isArray(parsedTags)) {
                tags = [...new Set(['v3-import', ...parsedTags.filter((t): t is string => typeof t === 'string').map((t) => redactLocalText(t))])];
              }
            } catch {
              const split = rawTags.split(',').map((s) => redactLocalText(s.trim())).filter(Boolean);
              tags = [...new Set(['v3-import', ...split])];
            }
          }
          const updatedAt = typeof r['updated_at'] === 'number'
            ? r['updated_at']
            : typeof r['updatedAt'] === 'number'
              ? r['updatedAt']
              : Date.now();
          const res = insert.run(id, scope, scopeId, redactLocalText(rawTitle), redactLocalText(detail), JSON.stringify(tags), updatedAt);
          if (res.changes > 0) memoriesImported += 1;
        }
      }

      // 4b. Knowledge graph nodes & edges
      if (tables.has('knowledge_nodes')) {
        ensureKnowledgeTables();
        const nodeIdMap = new Map<string, string>();
        const nodes = srcDb.query<Record<string, unknown>, []>('SELECT * FROM knowledge_nodes').all();
        const insertNode = options.sink.db.query(
          'INSERT OR IGNORE INTO mod_knowledge_nodes (id, space, slug, title, body, source_uri, revision, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        );
        for (let idx = 0; idx < nodes.length; idx += 1) {
          const n = nodes[idx]!;
          const title = typeof n['title'] === 'string' && n['title'].trim() ? n['title'].trim() : `node_${idx + 1}`;
          const space = typeof n['space'] === 'string' && n['space'].trim() ? n['space'].trim() : 'default';
          const slug = typeof n['slug'] === 'string' && n['slug'].trim() ? n['slug'].trim() : slugify(title);
          const origId = typeof n['id'] === 'string' && n['id'].trim() ? n['id'].trim() : `${space}:${slug}:${idx}`;
          const newId = typeof n['id'] === 'string' && n['id'].trim()
            ? `v3_${n['id'].trim()}`
            : deterministicId('kn', `${sqliteRel}:${origId}`);
          const body = typeof n['body'] === 'string'
            ? n['body']
            : typeof n['content'] === 'string'
              ? n['content']
              : typeof n['summary'] === 'string'
                ? n['summary']
                : '';
          const rawSourceUri = typeof n['source_uri'] === 'string' && n['source_uri'].trim() ? n['source_uri'].trim() : null;
          const sourceUri = rawSourceUri ? (sanitizeHttpUrl(rawSourceUri) ?? redactLocalText(rawSourceUri)) : null;
          const revision = typeof n['revision'] === 'number' ? n['revision'] : 1;
          const updatedAt = typeof n['updated_at'] === 'number' ? n['updated_at'] : Date.now();
          const res = insertNode.run(newId, space, slug, redactLocalText(title), redactLocalText(body), sourceUri, revision, updatedAt);
          nodeIdMap.set(origId, newId);
          if (res.changes > 0) knowledgeNodesImported += 1;
        }
        if (tables.has('knowledge_edges')) {
          const edges = srcDb.query<Record<string, unknown>, []>('SELECT * FROM knowledge_edges').all();
          const insertEdge = options.sink.db.query(
            'INSERT OR IGNORE INTO mod_knowledge_edges (id, from_id, to_id, relation, created_at) VALUES (?, ?, ?, ?, ?)',
          );
          for (let idx = 0; idx < edges.length; idx += 1) {
            const e = edges[idx]!;
            const fromOrig = typeof e['from_id'] === 'string' ? e['from_id'] : typeof e['source_id'] === 'string' ? e['source_id'] : '';
            const toOrig = typeof e['to_id'] === 'string' ? e['to_id'] : typeof e['target_id'] === 'string' ? e['target_id'] : '';
            const fromId = nodeIdMap.get(fromOrig);
            const toId = nodeIdMap.get(toOrig);
            if (!fromId || !toId) continue;
            const relation = typeof e['relation'] === 'string' ? e['relation'] : typeof e['kind'] === 'string' ? e['kind'] : 'related';
            const edgeId = typeof e['id'] === 'string' && e['id'].trim()
              ? `v3_${e['id'].trim()}`
              : deterministicId('ke', `${sqliteRel}:${fromId}:${toId}:${relation}:${idx}`);
            const createdAt = typeof e['created_at'] === 'number' ? e['created_at'] : Date.now();
            const res = insertEdge.run(edgeId, fromId, toId, redactLocalText(relation), createdAt);
            if (res.changes > 0) knowledgeEdgesImported += 1;
          }
        }
      }
    } catch (err) {
      warnings.push(`Could not import ${sqliteRel}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      srcDb?.close();
    }
  }

  // 5. Calendar events (`daemon/calendar/events.json` — supports BOTH `{ version: 1, events: [...] }` and raw arrays)
  const v3CalPath = join(sourceDir, 'daemon', 'calendar', 'events.json');
  if (existsSync(v3CalPath)) {
    try {
      const parsed = JSON.parse(readFileSync(v3CalPath, 'utf8')) as unknown;
      const list = extractArrayFromJson(parsed, ['events', 'items']);
      if (list.length > 0) {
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
        for (let idx = 0; idx < list.length; idx += 1) {
          const item = list[idx];
          if (!item || typeof item !== 'object') continue;
          const r = item as Record<string, unknown>;
          const title = typeof r['title'] === 'string' ? redactLocalText(r['title']) : '';
          const startIso = typeof r['startIso'] === 'string' ? r['startIso'] : typeof r['start'] === 'string' ? r['start'] : '';
          const endIso = typeof r['endIso'] === 'string' ? r['endIso'] : typeof r['end'] === 'string' ? r['end'] : '';
          const startMs = Date.parse(startIso);
          if (!title || !Number.isFinite(startMs)) continue;
          const parsedEnd = endIso ? Date.parse(endIso) : startMs + 3_600_000;
          const endMs = Number.isFinite(parsedEnd) && parsedEnd >= startMs ? parsedEnd : startMs + 3_600_000;
          const id = typeof r['id'] === 'string' && r['id'].trim()
            ? `v3_${r['id'].trim()}`
            : deterministicId('cal', `${idx}:${title}:${startMs}:${endMs}`);
          const calendarId = typeof r['calendarId'] === 'string' && r['calendarId'].trim() ? r['calendarId'].trim() : 'primary';
          const location = typeof r['location'] === 'string' && r['location'].trim() ? redactLocalText(r['location'].trim()) : null;
          const notes = typeof r['notes'] === 'string' && r['notes'].trim()
            ? redactLocalText(r['notes'].trim())
            : typeof r['description'] === 'string' && r['description'].trim()
              ? redactLocalText(r['description'].trim())
              : null;
          const res = insert.run(id, calendarId, title, startMs, endMs, new Date(startMs).toISOString(), new Date(endMs).toISOString(), location, notes);
          if (res.changes > 0) calendarEventsImported += 1;
        }
      }
    } catch (err) {
      warnings.push(`Could not import v3 calendar events: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 6. Durable Permission Rules (`shared/permission-rules.json`)
  for (const rel of [join('shared', 'permission-rules.json'), 'permission-rules.json']) {
    const full = join(sourceDir, rel);
    if (!existsSync(full)) continue;
    try {
      const parsed = JSON.parse(readFileSync(full, 'utf8')) as unknown;
      const list = extractArrayFromJson(parsed, ['rules', 'items']);
      for (let idx = 0; idx < list.length; idx += 1) {
        const item = list[idx];
        if (!item || typeof item !== 'object') continue;
        const r = item as Record<string, unknown>;
        const toolName = typeof r['toolName'] === 'string' ? r['toolName'] : typeof r['tool'] === 'string' ? r['tool'] : undefined;
        const action = r['action'] === 'allow' || r['action'] === 'deny'
          ? r['action']
          : r['decision'] === 'allow' || r['decision'] === 'deny'
            ? r['decision']
            : undefined;
        if (!toolName || !action) continue;
        const rawScope = typeof r['scope'] === 'string' ? r['scope'] : 'always';
        const scope = rawScope === 'workspace' || rawScope === 'session' || rawScope === 'always' ? rawScope : 'always';
        const workspaceRoot = typeof r['workspaceRoot'] === 'string' ? r['workspaceRoot'] : undefined;
        const commandPrefix = typeof r['commandPrefix'] === 'string' ? redactLocalText(r['commandPrefix']) : undefined;
        const pathPrefix = typeof r['pathPrefix'] === 'string' ? r['pathPrefix'] : undefined;
        const id = typeof r['id'] === 'string' && r['id'].trim()
          ? `v3_${r['id'].trim()}`
          : deterministicId('rule', `${rel}:${idx}:${scope}:${toolName}:${action}:${commandPrefix ?? ''}:${pathPrefix ?? ''}`);
        options.sink.savePermissionRule({
          id,
          scope,
          toolName,
          action,
          ...(workspaceRoot ? { workspaceRoot } : {}),
          ...(commandPrefix ? { commandPrefix } : {}),
          ...(pathPrefix ? { pathPrefix } : {}),
          createdAt: typeof r['createdAt'] === 'number' ? r['createdAt'] : Date.now(),
        });
        permissionRulesImported += 1;
      }
    } catch (err) {
      warnings.push(`Could not import ${rel}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 7. Owner Profile (`daemon/owner-profile.md` / `shared/owner-profile.json`)
  const ownerMdPaths = [join('daemon', 'owner-profile.md'), join('shared', 'owner-profile.md'), 'owner-profile.md'];
  const ownerJsonPaths = [join('daemon', 'owner-profile.json'), join('shared', 'owner-profile.json')];
  const ensureOwnerProfileTable = (): void => {
    options.sink.db.exec(`
      CREATE TABLE IF NOT EXISTS mod_owner_profile (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        display_name TEXT NOT NULL,
        email TEXT,
        phone TEXT,
        timezone TEXT,
        aliases_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
  };
  for (const rel of ownerJsonPaths) {
    const rec = readJsonRecordSafe(join(sourceDir, rel));
    if (!rec) continue;
    const displayName = typeof rec['displayName'] === 'string'
      ? rec['displayName']
      : typeof rec['name'] === 'string'
        ? rec['name']
        : '';
    if (!displayName.trim()) continue;
    ensureOwnerProfileTable();
    const aliases = Array.isArray(rec['aliases']) ? rec['aliases'].filter((a): a is string => typeof a === 'string') : [];
    options.sink.db.query(
      'INSERT OR REPLACE INTO mod_owner_profile (id, display_name, email, phone, timezone, aliases_json, updated_at) VALUES (1, ?, ?, ?, ?, ?, ?)',
    ).run(
      redactLocalText(displayName.trim()),
      typeof rec['email'] === 'string' ? redactLocalText(rec['email'].trim()) : null,
      typeof rec['phone'] === 'string' ? redactLocalText(rec['phone'].trim()) : null,
      typeof rec['timezone'] === 'string' ? rec['timezone'].trim() : null,
      JSON.stringify(aliases.map((a) => redactLocalText(a))),
      Date.now(),
    );
    ownerProfileImported = true;
    break;
  }
  for (const rel of ownerMdPaths) {
    const full = join(sourceDir, rel);
    if (!existsSync(full)) continue;
    const md = readFileSync(full, 'utf8').trim();
    if (!md) continue;
    const safeMd = redactLocalText(md);
    options.sink.setSetting('owner.profileMarkdown', safeMd);
    if (!ownerProfileImported) {
      ensureOwnerProfileTable();
      const nameMatch = /^(?:#\s+|Name:\s*)(.+)$/im.exec(safeMd);
      const emailMatch = /^Email:\s*([^\s]+@[^\s]+)$/im.exec(safeMd);
      const tzMatch = /^Timezone:\s*(.+)$/im.exec(safeMd);
      options.sink.db.query(
        'INSERT OR IGNORE INTO mod_owner_profile (id, display_name, email, phone, timezone, aliases_json, updated_at) VALUES (1, ?, ?, ?, ?, ?, ?)',
      ).run(
        nameMatch?.[1]?.trim() || 'Owner',
        emailMatch?.[1]?.trim() || null,
        null,
        tzMatch?.[1]?.trim() || null,
        '[]',
        Date.now(),
      );
      ownerProfileImported = true;
    }
    break;
  }

  // 8. Skills (`skills/*.md`, `skills/<name>/SKILL.md`, `shared/skills/...`) -> matches live `mod-skills` SQLite schema
  const skillDirs = ['skills', join('shared', 'skills')];
  for (const sub of skillDirs) {
    const dir = join(sourceDir, sub);
    if (!existsSync(dir)) continue;
    let entries: string[];
    try { entries = readdirSync(dir).sort(); } catch { continue; }
    const candidates: Array<{ name: string; filePath: string }> = [];
    for (const entry of entries) {
      const full = join(dir, entry);
      let st: ReturnType<typeof statSync>;
      try { st = statSync(full); } catch { continue; }
      if (st.isFile() && entry.endsWith('.md')) {
        candidates.push({ name: basename(entry, '.md'), filePath: full });
      } else if (st.isDirectory()) {
        const skillMd = join(full, 'SKILL.md');
        if (existsSync(skillMd)) candidates.push({ name: entry, filePath: skillMd });
      }
    }
    if (candidates.length > 0) {
      options.sink.db.exec(`
        CREATE TABLE IF NOT EXISTS mod_skills (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL UNIQUE,
          description TEXT NOT NULL,
          body TEXT NOT NULL,
          source_path TEXT,
          updated_at INTEGER NOT NULL
        );
      `);
      const insert = options.sink.db.query(
        'INSERT OR IGNORE INTO mod_skills (id, name, description, body, source_path, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      );
      for (const c of candidates) {
        try {
          const raw = readFileSync(c.filePath, 'utf8');
          const { meta, body } = parseMarkdownFrontmatter(raw);
          const name = meta['name'] || c.name;
          const desc = meta['description'] || body.split('\n')[0]?.slice(0, 140) || `Imported skill ${name}`;
          const res = insert.run(`v3_skill_${slugify(name)}`, redactLocalText(name), redactLocalText(desc), redactLocalText(body), c.filePath, Date.now());
          if (res.changes > 0) skillsImported += 1;
        } catch (err) {
          warnings.push(`Could not import skill ${c.filePath}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
  }

  // 9. Templates (`templates/*.md`, `shared/templates/*.md`, `templates.json`, `shared/templates.json`)
  const ensureTemplatesTable = (): void => {
    options.sink.db.exec(`
      CREATE TABLE IF NOT EXISTS mod_templates (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        body TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
  };
  for (const sub of ['templates', join('shared', 'templates')]) {
    const dir = join(sourceDir, sub);
    if (!existsSync(dir)) continue;
    let entries: string[];
    try { entries = readdirSync(dir).filter((f) => f.endsWith('.md') || f.endsWith('.txt')).sort(); } catch { continue; }
    if (entries.length === 0) continue;
    ensureTemplatesTable();
    const insert = options.sink.db.query(
      'INSERT OR IGNORE INTO mod_templates (id, name, body, updated_at) VALUES (?, ?, ?, ?)',
    );
    for (const entry of entries) {
      const name = basename(entry, extname(entry));
      const body = readFileSync(join(dir, entry), 'utf8').trim();
      if (!body) continue;
      const res = insert.run(`v3_tpl_${slugify(name)}`, redactLocalText(name), redactLocalText(body), Date.now());
      if (res.changes > 0) templatesImported += 1;
    }
  }
  for (const rel of ['templates.json', join('shared', 'templates.json')]) {
    const full = join(sourceDir, rel);
    if (!existsSync(full)) continue;
    try {
      const list = extractArrayFromJson(JSON.parse(readFileSync(full, 'utf8')), ['templates', 'items']);
      if (list.length > 0) {
        ensureTemplatesTable();
        const insert = options.sink.db.query(
          'INSERT OR IGNORE INTO mod_templates (id, name, body, updated_at) VALUES (?, ?, ?, ?)',
        );
        for (const item of list) {
          if (!item || typeof item !== 'object') continue;
          const r = item as Record<string, unknown>;
          const name = typeof r['name'] === 'string' ? r['name'].trim() : '';
          const body = typeof r['body'] === 'string' ? r['body'] : typeof r['content'] === 'string' ? r['content'] : '';
          if (!name || !body.trim()) continue;
          const id = typeof r['id'] === 'string' && r['id'].trim() ? `v3_${r['id'].trim()}` : `v3_tpl_${slugify(name)}`;
          const res = insert.run(id, redactLocalText(name), redactLocalText(body), Date.now());
          if (res.changes > 0) templatesImported += 1;
        }
      }
    } catch (err) {
      warnings.push(`Could not import ${rel}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 10. Bookmarks (`bookmarks/*.txt`, `bookmarks.json`, `shared/bookmarks.json`) — sanitizes URLs & query params
  const ensureBookmarksTable = (): void => {
    options.sink.db.exec(`
      CREATE TABLE IF NOT EXISTS mod_bookmarks (
        id TEXT PRIMARY KEY,
        url TEXT NOT NULL,
        title TEXT NOT NULL,
        notes TEXT,
        tags_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
  };
  const insertSafeBookmark = (id: string, rawUrl: string, rawTitle: string, notes: string | null, tags: string[]): void => {
    const safeUrl = sanitizeHttpUrl(rawUrl, false);
    if (!safeUrl) return;
    ensureBookmarksTable();
    const cleanTags = [...new Set(tags.map((t) => redactLocalText(t.trim()).toLowerCase()).filter(Boolean))];
    const title = redactLocalText(rawTitle.trim()) || safeUrl;
    const res = options.sink.db.query(
      'INSERT OR IGNORE INTO mod_bookmarks (id, url, title, notes, tags_json, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(id, safeUrl, title, notes ? redactLocalText(notes) : null, JSON.stringify(cleanTags), Date.now());
    if (res.changes > 0) bookmarksImported += 1;
  };
  for (const sub of ['bookmarks', join('shared', 'bookmarks')]) {
    const dir = join(sourceDir, sub);
    if (!existsSync(dir)) continue;
    let entries: string[];
    try { entries = readdirSync(dir).filter((f) => f.endsWith('.txt')).sort(); } catch { continue; }
    for (const entry of entries) {
      const lines = readFileSync(join(dir, entry), 'utf8').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const urlLine = lines.find((l) => /^https?:\/\//i.test(l));
      if (!urlLine) continue;
      const title = basename(entry, '.txt');
      const notes = lines.filter((l) => l !== urlLine).join('\n') || null;
      insertSafeBookmark(`v3_bm_${slugify(title)}`, urlLine, title, notes, ['v3-import']);
    }
  }
  for (const rel of ['bookmarks.json', join('shared', 'bookmarks.json')]) {
    const full = join(sourceDir, rel);
    if (!existsSync(full)) continue;
    try {
      const list = extractArrayFromJson(JSON.parse(readFileSync(full, 'utf8')), ['bookmarks', 'items']);
      for (let idx = 0; idx < list.length; idx += 1) {
        const item = list[idx];
        if (!item || typeof item !== 'object') continue;
        const r = item as Record<string, unknown>;
        const url = typeof r['url'] === 'string' ? r['url'] : '';
        const title = typeof r['title'] === 'string' ? r['title'] : url;
        const notes = typeof r['notes'] === 'string' ? r['notes'] : null;
        const tags = Array.isArray(r['tags']) ? r['tags'].filter((t): t is string => typeof t === 'string') : [];
        const id = typeof r['id'] === 'string' && r['id'].trim()
          ? `v3_${r['id'].trim()}`
          : deterministicId('bm', `${rel}:${idx}:${url}:${title}`);
        insertSafeBookmark(id, url, title, notes, ['v3-import', ...tags]);
      }
    } catch (err) {
      warnings.push(`Could not import ${rel}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 11. Schedules (`daemon/schedules/jobs.json`, `schedules/jobs.json`, `jobs.json`)
  for (const rel of [join('daemon', 'schedules', 'jobs.json'), join('schedules', 'jobs.json'), 'jobs.json']) {
    const full = join(sourceDir, rel);
    if (!existsSync(full)) continue;
    try {
      const list = extractArrayFromJson(JSON.parse(readFileSync(full, 'utf8')), ['jobs', 'schedules', 'items']);
      if (list.length > 0) {
        options.sink.db.exec(`
          CREATE TABLE IF NOT EXISTS mod_schedules (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            cron TEXT NOT NULL,
            prompt TEXT NOT NULL,
            enabled INTEGER NOT NULL DEFAULT 1,
            last_run_at INTEGER,
            created_at INTEGER NOT NULL
          );
        `);
        const insert = options.sink.db.query(
          'INSERT OR IGNORE INTO mod_schedules (id, name, cron, prompt, enabled, last_run_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        );
        for (let idx = 0; idx < list.length; idx += 1) {
          const item = list[idx];
          if (!item || typeof item !== 'object') continue;
          const r = item as Record<string, unknown>;
          const name = typeof r['name'] === 'string' ? r['name'].trim() : '';
          const cron = typeof r['cron'] === 'string' ? r['cron'].trim() : typeof r['schedule'] === 'string' ? r['schedule'].trim() : '';
          const prompt = typeof r['prompt'] === 'string' ? r['prompt'].trim() : typeof r['command'] === 'string' ? r['command'].trim() : '';
          if (!name || !cron || !prompt || cron.split(/\s+/).length !== 5) continue;
          const id = typeof r['id'] === 'string' && r['id'].trim()
            ? `v3_${r['id'].trim()}`
            : deterministicId('sched', `${rel}:${idx}:${name}:${cron}`);
          const enabled = r['enabled'] === false ? 0 : 1;
          const res = insert.run(id, redactLocalText(name), cron, redactLocalText(prompt), enabled, null, Date.now());
          if (res.changes > 0) schedulesImported += 1;
        }
      }
    } catch (err) {
      warnings.push(`Could not import ${rel}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 12. Workflows / Routines (`agent/routines/routines.json`, `daemon/workflows.json`) -> matches live `mod-workflows` schema
  for (const rel of [join('agent', 'routines', 'routines.json'), join('daemon', 'workflows.json'), 'workflows.json']) {
    const full = join(sourceDir, rel);
    if (!existsSync(full)) continue;
    try {
      const list = extractArrayFromJson(JSON.parse(readFileSync(full, 'utf8')), ['routines', 'workflows', 'items']);
      if (list.length > 0) {
        options.sink.db.exec(`
          CREATE TABLE IF NOT EXISTS mod_workflows (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            description TEXT NOT NULL,
            steps_json TEXT NOT NULL,
            updated_at INTEGER NOT NULL
          );
        `);
        const insert = options.sink.db.query(
          'INSERT OR IGNORE INTO mod_workflows (id, name, description, steps_json, updated_at) VALUES (?, ?, ?, ?, ?)',
        );
        for (let idx = 0; idx < list.length; idx += 1) {
          const item = list[idx];
          if (!item || typeof item !== 'object') continue;
          const r = item as Record<string, unknown>;
          const name = typeof r['name'] === 'string' ? r['name'].trim() : '';
          if (!name) continue;
          const desc = typeof r['description'] === 'string' ? r['description'] : '';
          const rawSteps = Array.isArray(r['steps'])
            ? r['steps']
            : typeof r['prompt'] === 'string'
              ? [{ id: 'step_1', name: 'Step 1', prompt: r['prompt'] }]
              : [];
          const normalizedSteps = rawSteps
            .map((st, sIdx) => {
              if (!st || typeof st !== 'object') return null;
              const sr = st as Record<string, unknown>;
              const prompt = typeof sr['prompt'] === 'string' ? sr['prompt'].trim() : '';
              if (!prompt) return null;
              const sid = typeof sr['id'] === 'string' && sr['id'].trim() ? sr['id'].trim() : `step_${sIdx + 1}`;
              const sname = typeof sr['name'] === 'string' && sr['name'].trim() ? sr['name'].trim() : `Step ${sIdx + 1}`;
              const dependsOn = Array.isArray(sr['dependsOn'])
                ? sr['dependsOn'].filter((d): d is string => typeof d === 'string' && d.trim().length > 0)
                : undefined;
              return {
                id: sid,
                name: redactLocalText(sname),
                prompt: redactLocalText(prompt),
                ...(dependsOn && dependsOn.length > 0 ? { dependsOn } : {}),
              };
            })
            .filter((s): s is NonNullable<typeof s> => s !== null);
          if (normalizedSteps.length === 0) continue;
          const id = typeof r['id'] === 'string' && r['id'].trim()
            ? `v3_${r['id'].trim()}`
            : deterministicId('wf', `${rel}:${idx}:${name}`);
          const res = insert.run(id, redactLocalText(name), redactLocalText(desc), JSON.stringify(normalizedSteps), Date.now());
          if (res.changes > 0) workflowsImported += 1;
        }
      }
    } catch (err) {
      warnings.push(`Could not import ${rel}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 13. Occasions (`daemon/occasions-state.json`, `occasions-state.json`, `daemon/occasions.json`)
  for (const rel of [join('daemon', 'occasions-state.json'), 'occasions-state.json', join('daemon', 'occasions.json')]) {
    const full = join(sourceDir, rel);
    if (!existsSync(full)) continue;
    try {
      const list = extractArrayFromJson(JSON.parse(readFileSync(full, 'utf8')), ['occasions', 'items']);
      if (list.length > 0) {
        options.sink.db.exec(`
          CREATE TABLE IF NOT EXISTS mod_occasions (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            kind TEXT NOT NULL,
            month INTEGER NOT NULL,
            day INTEGER NOT NULL,
            year INTEGER,
            notes TEXT
          );
        `);
        const insert = options.sink.db.query(
          'INSERT OR IGNORE INTO mod_occasions (id, title, kind, month, day, year, notes) VALUES (?, ?, ?, ?, ?, ?, ?)',
        );
        for (let idx = 0; idx < list.length; idx += 1) {
          const item = list[idx];
          if (!item || typeof item !== 'object') continue;
          const r = item as Record<string, unknown>;
          const title = typeof r['title'] === 'string' ? r['title'].trim() : typeof r['name'] === 'string' ? r['name'].trim() : '';
          const month = typeof r['month'] === 'number' && Number.isInteger(r['month']) ? r['month'] : 0;
          const day = typeof r['day'] === 'number' && Number.isInteger(r['day']) ? r['day'] : 0;
          const maxDay = MAX_DAYS_PER_MONTH[month] ?? 0;
          if (!title || month < 1 || month > 12 || day < 1 || day > maxDay) continue;
          const id = typeof r['id'] === 'string' && r['id'].trim()
            ? `v3_${r['id'].trim()}`
            : deterministicId('occ', `${rel}:${idx}:${title}:${month}:${day}`);
          const rawKind = typeof r['kind'] === 'string' ? r['kind'].trim().toLowerCase() : 'other';
          const kind = VALID_OCCASION_KINDS.has(rawKind) ? rawKind : 'other';
          const year = typeof r['year'] === 'number' && Number.isInteger(r['year']) ? r['year'] : null;
          const notes = typeof r['notes'] === 'string' ? redactLocalText(r['notes']) : null;
          const res = insert.run(id, redactLocalText(title), kind, month, day, year, notes);
          if (res.changes > 0) occasionsImported += 1;
        }
      }
    } catch (err) {
      warnings.push(`Could not import ${rel}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 14. Watchers (`shared/watchers.json`, `daemon/watchers.json`, `watchers.json`) -> matches live `mod-watchers` schema
  for (const rel of [join('shared', 'watchers.json'), join('daemon', 'watchers.json'), 'watchers.json']) {
    const full = join(sourceDir, rel);
    if (!existsSync(full)) continue;
    try {
      const list = extractArrayFromJson(JSON.parse(readFileSync(full, 'utf8')), ['watchers', 'items']);
      if (list.length > 0) {
        options.sink.db.exec(`
          CREATE TABLE IF NOT EXISTS mod_watchers (
            id TEXT PRIMARY KEY,
            workspace_root TEXT NOT NULL,
            path TEXT NOT NULL,
            label TEXT NOT NULL,
            last_hash TEXT,
            updated_at INTEGER NOT NULL
          );
        `);
        const insert = options.sink.db.query(
          'INSERT OR IGNORE INTO mod_watchers (id, workspace_root, path, label, last_hash, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
        );
        for (let idx = 0; idx < list.length; idx += 1) {
          const item = list[idx];
          if (!item || typeof item !== 'object') continue;
          const r = item as Record<string, unknown>;
          const rawTarget = typeof r['path'] === 'string' ? r['path'].trim() : typeof r['targetPath'] === 'string' ? r['targetPath'].trim() : '';
          if (!rawTarget) continue;
          const workspaceRoot = typeof r['workspaceRoot'] === 'string' && r['workspaceRoot'].trim()
            ? r['workspaceRoot'].trim()
            : isAbsolute(rawTarget)
              ? dirname(rawTarget)
              : sourceDir;
          const relTarget = isAbsolute(rawTarget) && !relative(workspaceRoot, rawTarget).startsWith('..')
            ? relative(workspaceRoot, rawTarget) || basename(rawTarget)
            : rawTarget;
          const label = typeof r['label'] === 'string' && r['label'].trim()
            ? r['label'].trim()
            : typeof r['name'] === 'string' && r['name'].trim()
              ? r['name'].trim()
              : `Watch ${basename(relTarget)}`;
          const id = typeof r['id'] === 'string' && r['id'].trim()
            ? `v3_${r['id'].trim()}`
            : deterministicId('watch', `${rel}:${idx}:${workspaceRoot}:${relTarget}`);
          const res = insert.run(id, workspaceRoot, relTarget, redactLocalText(label), null, Date.now());
          if (res.changes > 0) watchersImported += 1;
        }
      }
    } catch (err) {
      warnings.push(`Could not import ${rel}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 15. Notes (`agent/notes/notes.json`, `shared/notes.json`) -> `mod_memories` tagged `["v3-import","note"]`
  for (const rel of [join('agent', 'notes', 'notes.json'), join('shared', 'notes.json')]) {
    const full = join(sourceDir, rel);
    if (!existsSync(full)) continue;
    try {
      const list = extractArrayFromJson(JSON.parse(readFileSync(full, 'utf8')), ['notes', 'items']);
      if (list.length > 0) {
        ensureMemoryTable();
        const insert = options.sink.db.query(
          'INSERT OR IGNORE INTO mod_memories (id, scope, scope_id, title, content, tags_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        );
        for (let idx = 0; idx < list.length; idx += 1) {
          const item = list[idx];
          if (!item || typeof item !== 'object') continue;
          const r = item as Record<string, unknown>;
          const body = typeof r['body'] === 'string' ? r['body'] : typeof r['content'] === 'string' ? r['content'] : typeof r['text'] === 'string' ? r['text'] : '';
          if (!body.trim()) continue;
          const title = typeof r['title'] === 'string' && r['title'].trim() ? r['title'].trim() : body.trim().split('\n')[0]!.slice(0, 80);
          const id = typeof r['id'] === 'string' && r['id'].trim()
            ? `v3_note_${r['id'].trim()}`
            : deterministicId('note', `${rel}:${idx}:${title}:${body}`);
          const res = insert.run(id, 'global', null, redactLocalText(title), redactLocalText(body), '["v3-import","note"]', Date.now());
          if (res.changes > 0) memoriesImported += 1;
        }
      }
    } catch (err) {
      warnings.push(`Could not import ${rel}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 16. Channel profiles (`daemon/channels.json`, `shared/channels.json`) — validates `kind` and sanitizes webhook URLs
  for (const rel of [join('daemon', 'channels.json'), join('shared', 'channels.json'), 'channels.json']) {
    const full = join(sourceDir, rel);
    if (!existsSync(full)) continue;
    try {
      const list = extractArrayFromJson(JSON.parse(readFileSync(full, 'utf8')), ['channels', 'profiles', 'items']);
      if (list.length > 0) {
        options.sink.db.exec(`
          CREATE TABLE IF NOT EXISTS mod_channel_profiles (
            id TEXT PRIMARY KEY,
            kind TEXT NOT NULL,
            label TEXT NOT NULL,
            target TEXT NOT NULL,
            enabled INTEGER NOT NULL DEFAULT 1,
            created_at INTEGER NOT NULL
          );
        `);
        const insert = options.sink.db.query(
          'INSERT OR IGNORE INTO mod_channel_profiles (id, kind, label, target, enabled, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        );
        for (let idx = 0; idx < list.length; idx += 1) {
          const item = list[idx];
          if (!item || typeof item !== 'object') continue;
          const r = item as Record<string, unknown>;
          const rawKind = (typeof r['kind'] === 'string' ? r['kind'] : typeof r['type'] === 'string' ? r['type'] : '').trim().toLowerCase();
          const label = typeof r['label'] === 'string' ? r['label'].trim() : typeof r['name'] === 'string' ? r['name'].trim() : '';
          const rawTarget = typeof r['target'] === 'string' ? r['target'].trim() : typeof r['channel'] === 'string' ? r['channel'].trim() : '';
          if (!VALID_CHANNEL_KINDS.has(rawKind) || !label || !rawTarget) continue;
          let safeTarget = redactLocalText(rawTarget);
          if (rawKind === 'webhook' || /^[a-z][a-z0-9+.-]*:\/\//i.test(rawTarget)) {
            const sanitized = sanitizeHttpUrl(rawTarget, true);
            if (!sanitized) continue;
            safeTarget = sanitized;
          }
          const id = typeof r['id'] === 'string' && r['id'].trim()
            ? `v3_${r['id'].trim()}`
            : deterministicId('ch', `${rel}:${idx}:${rawKind}:${label}:${safeTarget}`);
          const enabled = r['enabled'] === false ? 0 : 1;
          const res = insert.run(id, rawKind, redactLocalText(label), safeTarget, enabled, Date.now());
          if (res.changes > 0) channelsImported += 1;
        }
      }
    } catch (err) {
      warnings.push(`Could not import ${rel}: ${err instanceof Error ? err.message : String(err)}`);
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
    permissionRulesImported,
    knowledgeNodesImported,
    knowledgeEdgesImported,
    skillsImported,
    templatesImported,
    bookmarksImported,
    schedulesImported,
    workflowsImported,
    occasionsImported,
    watchersImported,
    channelsImported,
    ownerProfileImported,
    warnings,
  };
}
