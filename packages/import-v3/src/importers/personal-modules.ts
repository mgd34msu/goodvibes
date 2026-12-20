import { readdirSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import {
  MOD_BOOKMARKS_DDL,
  MOD_CALENDAR_EVENTS_DDL,
  MOD_OCCASIONS_DDL,
  MOD_OWNER_PROFILE_DDL,
  MOD_SKILLS_DDL,
  MOD_TEMPLATES_DDL,
} from '@goodvibes/contracts';
import { redactLocalText } from '@goodvibes/redaction';
import {
  deterministicId,
  extractBoundedArrayFromJson,
  type ImportContext,
  MAX_IMPORT_DIR_ENTRIES,
  parseMarkdownFrontmatter,
  readJsonRecordSafe,
  safeErrorSummary,
  sanitizeHttpUrl,
  slugify,
} from './shared.ts';

const VALID_OCCASION_KINDS = new Set(['birthday', 'anniversary', 'holiday', 'other']);
const MAX_DAYS_PER_MONTH = [0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

export function importCalendarEvents(ctx: ImportContext): number {
  let calendarEventsImported = 0;
  // 5. Calendar events (`daemon/calendar/events.json`, `agent/calendar/events.json` — supports `{ version, events }` and arrays)
  for (const calRel of [join('daemon', 'calendar', 'events.json'), join('agent', 'calendar', 'events.json')]) {
    const v3CalPath = ctx.resolveSrc(calRel);
    if (!ctx.safeFile(v3CalPath)) continue;
    try {
      const parsed = JSON.parse(ctx.readSafeText(v3CalPath)) as unknown;
      const list = extractBoundedArrayFromJson(parsed, ['events', 'items'], calRel, ctx.addWarning);
      if (list.length > 0) {
        ctx.sink.db.exec(MOD_CALENDAR_EVENTS_DDL);
        const insert = ctx.sink.db.query(
          'INSERT OR IGNORE INTO mod_calendar_events (id, calendar_id, title, start_ms, end_ms, start_iso, end_iso, location, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        );
        let txCalendarEventsImported = 0;
        const tx = ctx.sink.db.transaction(() => {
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
              : deterministicId('cal', `${calRel}:${idx}:${title}:${startMs}:${endMs}`);
            const calendarId = typeof r['calendarId'] === 'string' && r['calendarId'].trim() ? r['calendarId'].trim() : 'primary';
            const location = typeof r['location'] === 'string' && r['location'].trim() ? redactLocalText(r['location'].trim()) : null;
            const notes = typeof r['notes'] === 'string' && r['notes'].trim()
              ? redactLocalText(r['notes'].trim())
              : typeof r['description'] === 'string' && r['description'].trim()
                ? redactLocalText(r['description'].trim())
                : null;
            const res = insert.run(id, calendarId, title, startMs, endMs, new Date(startMs).toISOString(), new Date(endMs).toISOString(), location, notes);
            if (res.changes > 0) txCalendarEventsImported += 1;
          }
        });
        tx();
        calendarEventsImported += txCalendarEventsImported;
      }
    } catch (err) {
      ctx.addWarning(`Could not import v3 calendar events (${calRel}): ${safeErrorSummary(err)}`);
    }
  }
  return calendarEventsImported;
}

export function importOwnerProfile(ctx: ImportContext): boolean {
  let ownerProfileImported = false;
  // 7. Owner Profile (`daemon/owner-profile.md` / `shared/owner-profile.json`)
  const ownerMdPaths = [join('daemon', 'owner-profile.md'), join('shared', 'owner-profile.md'), 'owner-profile.md'];
  const ownerJsonPaths = [join('daemon', 'owner-profile.json'), join('shared', 'owner-profile.json')];
  const ensureOwnerProfileTable = (): void => {
    ctx.sink.db.exec(MOD_OWNER_PROFILE_DDL);
  };
  for (const rel of ownerJsonPaths) {
    const rec = readJsonRecordSafe(ctx.sourceDirReal, ctx.sourceDirReal, ctx.resolveSrc(rel));
    if (!rec) continue;
    const displayName = typeof rec['displayName'] === 'string'
      ? rec['displayName']
      : typeof rec['name'] === 'string'
        ? rec['name']
        : '';
    if (!displayName.trim()) continue;
    ensureOwnerProfileTable();
    const aliases = Array.isArray(rec['aliases']) ? rec['aliases'].filter((a): a is string => typeof a === 'string') : [];
    const res = ctx.sink.db.query(
      'INSERT OR IGNORE INTO mod_owner_profile (id, display_name, email, phone, timezone, aliases_json, updated_at) VALUES (1, ?, ?, ?, ?, ?, ?)',
    ).run(
      redactLocalText(displayName.trim()),
      typeof rec['email'] === 'string' ? redactLocalText(rec['email'].trim()) : null,
      typeof rec['phone'] === 'string' ? redactLocalText(rec['phone'].trim()) : null,
      typeof rec['timezone'] === 'string' ? rec['timezone'].trim() : null,
      JSON.stringify(aliases.map((a) => redactLocalText(a))),
      Date.now(),
    );
    if (res.changes > 0) ownerProfileImported = true;
    break;
  }
  for (const rel of ownerMdPaths) {
    const full = ctx.resolveSrc(rel);
    if (!ctx.safeFile(full)) continue;
    let md: string;
    try {
      md = ctx.readSafeText(full).trim();
    } catch (err) {
      ctx.addWarning(`Could not read ${rel}: ${safeErrorSummary(err)}`);
      continue;
    }
    if (!md) continue;
    const safeMd = redactLocalText(md);
    if (ctx.sink.getSetting<string | undefined>('owner.profileMarkdown', undefined) === undefined) {
      ctx.sink.setSetting('owner.profileMarkdown', safeMd);
    }
    if (!ownerProfileImported) {
      ensureOwnerProfileTable();
      const nameMatch = /^(?:#\s+|Name:\s*)(.+)$/im.exec(safeMd);
      const emailMatch = /^Email:\s*([^\s]+@[^\s]+)$/im.exec(safeMd);
      const tzMatch = /^Timezone:\s*(.+)$/im.exec(safeMd);
      const res = ctx.sink.db.query(
        'INSERT OR IGNORE INTO mod_owner_profile (id, display_name, email, phone, timezone, aliases_json, updated_at) VALUES (1, ?, ?, ?, ?, ?, ?)',
      ).run(
        nameMatch?.[1]?.trim() || 'Owner',
        emailMatch?.[1]?.trim() || null,
        null,
        tzMatch?.[1]?.trim() || null,
        '[]',
        Date.now(),
      );
      if (res.changes > 0) ownerProfileImported = true;
    }
    break;
  }
  return ownerProfileImported;
}

export function importSkills(ctx: ImportContext): number {
  let skillsImported = 0;
  // 8. Skills (`skills/*.md`, `skills/<name>/SKILL.md`, `shared/skills/...`) -> matches live `mod-skills` SQLite schema
  const ensureSkillsTable = (): void => {
    ctx.sink.db.exec(MOD_SKILLS_DDL);
    const cols = new Set(
      ctx.sink.db.query<{ name: string }, []>('PRAGMA table_info(mod_skills)').all().map((c) => c.name),
    );
    if (!cols.has('root_dir')) ctx.sink.db.exec('ALTER TABLE mod_skills ADD COLUMN root_dir TEXT');
    if (!cols.has('source_tier')) ctx.sink.db.exec('ALTER TABLE mod_skills ADD COLUMN source_tier TEXT');
    if (!cols.has('enabled')) ctx.sink.db.exec('ALTER TABLE mod_skills ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1');
    if (!cols.has('review_state')) ctx.sink.db.exec("ALTER TABLE mod_skills ADD COLUMN review_state TEXT NOT NULL DEFAULT 'draft'");
    if (!cols.has('triggers_json')) ctx.sink.db.exec("ALTER TABLE mod_skills ADD COLUMN triggers_json TEXT NOT NULL DEFAULT '[]'");
    if (!cols.has('tags_json')) ctx.sink.db.exec("ALTER TABLE mod_skills ADD COLUMN tags_json TEXT NOT NULL DEFAULT '[]'");
    if (!cols.has('requires_env_json')) ctx.sink.db.exec("ALTER TABLE mod_skills ADD COLUMN requires_env_json TEXT NOT NULL DEFAULT '[]'");
    if (!cols.has('requires_cmds_json')) ctx.sink.db.exec("ALTER TABLE mod_skills ADD COLUMN requires_cmds_json TEXT NOT NULL DEFAULT '[]'");
  };
  const parseFrontmatterList = (rawVal: string | undefined): string[] => {
    if (!rawVal) return [];
    const trimmed = rawVal.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      return trimmed
        .slice(1, -1)
        .split(',')
        .map((s) => s.trim().replace(/^["']|["']$/g, ''))
        .filter(Boolean);
    }
    return [trimmed.replace(/^["']|["']$/g, '')].filter(Boolean);
  };
  const resolveImportedSkillGovernance = (
    meta: Readonly<Record<string, string>>,
  ): { readonly reviewState: 'draft' | 'rejected'; readonly sourceTier: 'db'; readonly enabled: number } => {
    // NEVER trust self-attested v3 Markdown frontmatter to grant `source_tier: 'builtin'` or
    // `review_state: 'approved'`. Imported skills are always third-party (`db`) and require
    // explicit owner review (`draft`), unless explicitly marked `rejected`.
    const rawState = (meta['review_state'] ?? meta['reviewstate'] ?? '').trim().toLowerCase();
    const reviewState: 'draft' | 'rejected' = rawState === 'rejected' ? 'rejected' : 'draft';
    const enabled = (meta['enabled'] ?? '').trim().toLowerCase() === 'false' ? 0 : 1;
    return {
      reviewState,
      sourceTier: 'db',
      enabled,
    };
  };
  const skillDirs = ['skills', join('shared', 'skills')];
  for (const sub of skillDirs) {
    const dir = ctx.resolveSrc(sub);
    if (!ctx.safeDir(dir)) continue;
    let entries: string[];
    try { entries = readdirSync(dir).sort().slice(0, MAX_IMPORT_DIR_ENTRIES); } catch { continue; }
    const candidates: Array<{ name: string; filePath: string }> = [];
    for (const entry of entries) {
      const full = join(dir, entry);
      if (ctx.safeFile(full) && entry.endsWith('.md')) {
        candidates.push({ name: basename(entry, '.md'), filePath: full });
      } else if (ctx.safeDir(full)) {
        const skillMd = join(full, 'SKILL.md');
        if (ctx.safeFile(skillMd)) candidates.push({ name: entry, filePath: skillMd });
      }
    }
    if (candidates.length > 0) {
      ensureSkillsTable();
      const insert = ctx.sink.db.query(
        `INSERT OR IGNORE INTO mod_skills
         (id, name, description, body, source_path, root_dir, source_tier, updated_at, enabled, review_state, triggers_json, tags_json, requires_env_json, requires_cmds_json)
         VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, '[]', '[]')`,
      );
      let txSkillsImported = 0;
      const tx = ctx.sink.db.transaction(() => {
        for (const c of candidates) {
          try {
            const raw = ctx.readSafeText(c.filePath);
            const { meta, body } = parseMarkdownFrontmatter(raw);
            const name = meta['name'] || c.name;
            const desc = meta['description'] || body.split('\n')[0]?.slice(0, 140) || `Imported skill ${name}`;
            const gov = resolveImportedSkillGovernance(meta);
            const triggers = parseFrontmatterList(meta['triggers']).map((t) => redactLocalText(t));
            const tags = parseFrontmatterList(meta['tags']).map((t) => redactLocalText(t));
            const res = insert.run(
              `v3_skill_${slugify(name)}`,
              redactLocalText(name),
              redactLocalText(desc),
              redactLocalText(body),
              c.filePath,
              gov.sourceTier,
              Date.now(),
              gov.enabled,
              gov.reviewState,
              JSON.stringify(triggers),
              JSON.stringify(tags),
            );
            if (res.changes > 0) txSkillsImported += 1;
          } catch (err) {
            ctx.addWarning(`Could not import skill ${basename(c.filePath)}: ${safeErrorSummary(err)}`);
          }
        }
      });
      tx();
      skillsImported += txSkillsImported;
    }
  }
  return skillsImported;
}

export function importTemplates(ctx: ImportContext): number {
  let templatesImported = 0;
  // 9. Templates (`templates/*.md`, `shared/templates/*.md`, `templates.json`, `shared/templates.json`)
  const ensureTemplatesTable = (): void => {
    ctx.sink.db.exec(MOD_TEMPLATES_DDL);
    const cols = new Set(
      ctx.sink.db.query<{ name: string }, []>('PRAGMA table_info(mod_templates)').all().map((c) => c.name),
    );
    if (!cols.has('scope')) {
      ctx.sink.db.exec("ALTER TABLE mod_templates ADD COLUMN scope TEXT NOT NULL DEFAULT 'global'");
    }
    if (!cols.has('project_id')) {
      ctx.sink.db.exec("ALTER TABLE mod_templates ADD COLUMN project_id TEXT NOT NULL DEFAULT ''");
    }
  };
  for (const sub of ['templates', join('shared', 'templates')]) {
    const dir = ctx.resolveSrc(sub);
    if (!ctx.safeDir(dir)) continue;
    let entries: string[];
    try { entries = readdirSync(dir).filter((f) => f.endsWith('.md') || f.endsWith('.txt')).sort().slice(0, MAX_IMPORT_DIR_ENTRIES); } catch { continue; }
    if (entries.length === 0) continue;
    ensureTemplatesTable();
    const insert = ctx.sink.db.query(
      'INSERT OR IGNORE INTO mod_templates (id, name, scope, project_id, body, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    );
    let txTemplatesImported = 0;
    const tx = ctx.sink.db.transaction(() => {
      for (const entry of entries) {
        const fullTpl = join(dir, entry);
        if (!ctx.safeFile(fullTpl)) continue;
        const name = basename(entry, extname(entry));
        let body: string;
        try {
          body = ctx.readSafeText(fullTpl).trim();
        } catch (err) {
          ctx.addWarning(`Could not read template ${join(sub, entry)}: ${safeErrorSummary(err)}`);
          continue;
        }
        if (!body) continue;
        const res = insert.run(`v3_tpl_${slugify(name)}`, redactLocalText(name), 'global', '', redactLocalText(body), Date.now());
        if (res.changes > 0) txTemplatesImported += 1;
      }
    });
    tx();
    templatesImported += txTemplatesImported;
  }
  for (const rel of ['templates.json', join('shared', 'templates.json')]) {
    const full = ctx.resolveSrc(rel);
    if (!ctx.safeFile(full)) continue;
    try {
      const list = extractBoundedArrayFromJson(JSON.parse(ctx.readSafeText(full)), ['templates', 'items'], rel, ctx.addWarning);
      if (list.length > 0) {
        ensureTemplatesTable();
        const insert = ctx.sink.db.query(
          'INSERT OR IGNORE INTO mod_templates (id, name, scope, project_id, body, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
        );
        let txTemplatesImported = 0;
        const tx = ctx.sink.db.transaction(() => {
          for (const item of list) {
            if (!item || typeof item !== 'object') continue;
            const r = item as Record<string, unknown>;
            const name = typeof r['name'] === 'string' ? r['name'].trim() : '';
            const body = typeof r['body'] === 'string' ? r['body'] : typeof r['content'] === 'string' ? r['content'] : '';
            if (!name || !body.trim()) continue;
            const id = typeof r['id'] === 'string' && r['id'].trim() ? `v3_${r['id'].trim()}` : `v3_tpl_${slugify(name)}`;
            const rawScope = typeof r['scope'] === 'string' ? r['scope'].trim().toLowerCase() : 'global';
            const rawProjectId =
              typeof r['projectId'] === 'string'
                ? r['projectId'].trim()
                : typeof r['project_id'] === 'string'
                  ? r['project_id'].trim()
                  : '';
            const scope = rawScope === 'project' || Boolean(rawProjectId) ? 'project' : 'global';
            const projectId = scope === 'project' ? (rawProjectId || 'default') : '';
            const res = insert.run(id, redactLocalText(name), scope, projectId, redactLocalText(body), Date.now());
            if (res.changes > 0) txTemplatesImported += 1;
          }
        });
        tx();
        templatesImported += txTemplatesImported;
      }
    } catch (err) {
      ctx.addWarning(`Could not import ${rel}: ${safeErrorSummary(err)}`);
    }
  }
  return templatesImported;
}

export function importBookmarks(ctx: ImportContext): number {
  let bookmarksImported = 0;
  // 10. Bookmarks (`bookmarks/*.txt`, `bookmarks.json`, `shared/bookmarks.json`) — sanitizes URLs & query params
  const ensureBookmarksTable = (): void => {
    ctx.sink.db.exec(MOD_BOOKMARKS_DDL);
  };
  const insertSafeBookmark = (id: string, rawUrl: string, rawTitle: string, notes: string | null, tags: string[]): boolean => {
    const safeUrl = sanitizeHttpUrl(rawUrl, undefined, false);
    if (!safeUrl) return false;
    ensureBookmarksTable();
    const cleanTags = [...new Set(tags.map((t) => redactLocalText(t.trim()).toLowerCase()).filter(Boolean))];
    const title = redactLocalText(rawTitle.trim()) || safeUrl;
    const res = ctx.sink.db.query(
      'INSERT OR IGNORE INTO mod_bookmarks (id, url, title, notes, tags_json, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(id, safeUrl, title, notes ? redactLocalText(notes) : null, JSON.stringify(cleanTags), Date.now());
    return res.changes > 0;
  };
  for (const sub of ['bookmarks', join('shared', 'bookmarks')]) {
    const dir = ctx.resolveSrc(sub);
    if (!ctx.safeDir(dir)) continue;
    let entries: string[];
    try { entries = readdirSync(dir).filter((f) => f.endsWith('.txt')).sort().slice(0, MAX_IMPORT_DIR_ENTRIES); } catch { continue; }
    if (entries.length === 0) continue;
    ensureBookmarksTable();
    let txBookmarksImported = 0;
    const tx = ctx.sink.db.transaction(() => {
      for (const entry of entries) {
        const fullBm = join(dir, entry);
        if (!ctx.safeFile(fullBm)) continue;
        let rawBm: string;
        try {
          rawBm = ctx.readSafeText(fullBm);
        } catch (err) {
          ctx.addWarning(`Could not read bookmark ${join(sub, entry)}: ${safeErrorSummary(err)}`);
          continue;
        }
        const lines = rawBm.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        const urlLine = lines.find((l) => /^https?:\/\//i.test(l));
        if (!urlLine) continue;
        const title = basename(entry, '.txt');
        const notes = lines.filter((l) => l !== urlLine).join('\n') || null;
        if (insertSafeBookmark(`v3_bm_${slugify(title)}`, urlLine, title, notes, ['v3-import'])) {
          txBookmarksImported += 1;
        }
      }
    });
    tx();
    bookmarksImported += txBookmarksImported;
  }
  for (const rel of ['bookmarks.json', join('shared', 'bookmarks.json')]) {
    const full = ctx.resolveSrc(rel);
    if (!ctx.safeFile(full)) continue;
    try {
      const list = extractBoundedArrayFromJson(JSON.parse(ctx.readSafeText(full)), ['bookmarks', 'items'], rel, ctx.addWarning);
      if (list.length > 0) {
        ensureBookmarksTable();
        let txBookmarksImported = 0;
        const tx = ctx.sink.db.transaction(() => {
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
            if (insertSafeBookmark(id, url, title, notes, ['v3-import', ...tags])) {
              txBookmarksImported += 1;
            }
          }
        });
        tx();
        bookmarksImported += txBookmarksImported;
      }
    } catch (err) {
      ctx.addWarning(`Could not import ${rel}: ${safeErrorSummary(err)}`);
    }
  }
  return bookmarksImported;
}

export function importOccasions(ctx: ImportContext): number {
  let occasionsImported = 0;
  // 13. Occasions (`daemon/occasions-state.json`, `occasions-state.json`, `daemon/occasions.json`)
  for (const rel of [join('daemon', 'occasions-state.json'), 'occasions-state.json', join('daemon', 'occasions.json')]) {
    const full = ctx.resolveSrc(rel);
    if (!ctx.safeFile(full)) continue;
    try {
      const list = extractBoundedArrayFromJson(JSON.parse(ctx.readSafeText(full)), ['occasions', 'items'], rel, ctx.addWarning);
      if (list.length > 0) {
        ctx.sink.db.exec(MOD_OCCASIONS_DDL);
        const insert = ctx.sink.db.query(
          'INSERT OR IGNORE INTO mod_occasions (id, title, kind, month, day, year, notes) VALUES (?, ?, ?, ?, ?, ?, ?)',
        );
        let txOccasionsImported = 0;
        const tx = ctx.sink.db.transaction(() => {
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
            if (res.changes > 0) txOccasionsImported += 1;
          }
        });
        tx();
        occasionsImported += txOccasionsImported;
      }
    } catch (err) {
      ctx.addWarning(`Could not import ${rel}: ${safeErrorSummary(err)}`);
    }
  }
  return occasionsImported;
}
