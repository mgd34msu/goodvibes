import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import { redactLocalText } from '@goodvibes/redaction';

export interface BookmarkRecord {
  readonly id: string;
  readonly url: string;
  readonly title: string;
  readonly notes?: string | undefined;
  readonly tags: readonly string[];
  readonly createdAt: number;
}

const SENSITIVE_QUERY_KEY_RE = /^(?:token|access_token|refresh_token|id_token|secret|key|api_?key|code|sig|signature|auth|password|passwd|session|jwt)$/i;

function sanitizeBookmarkUrl(raw: string): string {
  const parsed = new URL(raw);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Bookmark URL must use http:// or https:// (got ${parsed.protocol})`);
  }
  parsed.username = '';
  parsed.password = '';
  for (const key of [...parsed.searchParams.keys()]) {
    if (SENSITIVE_QUERY_KEY_RE.test(key)) {
      parsed.searchParams.set(key, '[REDACTED]');
    }
  }
  return redactLocalText(parsed.toString());
}

export class BookmarkStore {
  constructor(private readonly db: Database) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mod_bookmarks (
        id TEXT PRIMARY KEY,
        url TEXT NOT NULL,
        title TEXT NOT NULL,
        notes TEXT,
        tags_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
  }

  save(input: { readonly url: string; readonly title: string; readonly notes?: string | undefined; readonly tags?: readonly string[] | undefined }): BookmarkRecord {
    const id = `bm_${randomUUID().slice(0, 10)}`;
    const url = sanitizeBookmarkUrl(input.url);
    const title = redactLocalText(input.title.trim());
    if (!title) throw new Error('Bookmark title cannot be empty');
    const notes = input.notes !== undefined ? redactLocalText(input.notes) : undefined;
    const tags = [...new Set((input.tags ?? []).map((t) => redactLocalText(t.trim()).toLowerCase()).filter(Boolean))];
    const createdAt = Date.now();
    this.db.query(
      'INSERT INTO mod_bookmarks (id, url, title, notes, tags_json, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(id, url, title, notes ?? null, JSON.stringify(tags), createdAt);
    return { id, url, title, ...(notes !== undefined ? { notes } : {}), tags, createdAt };
  }

  list(limit = 100): BookmarkRecord[] {
    const clamped = Math.max(1, Math.min(200, Math.floor(Number.isFinite(limit) ? limit : 100)));
    return this.db.query<
      { id: string; url: string; title: string; notes: string | null; tags_json: string; created_at: number },
      [number]
    >('SELECT * FROM mod_bookmarks ORDER BY created_at DESC LIMIT ?').all(clamped).map((r) => ({
      id: r.id,
      url: r.url,
      title: r.title,
      ...(r.notes !== null ? { notes: r.notes } : {}),
      tags: JSON.parse(r.tags_json) as string[],
      createdAt: r.created_at,
    }));
  }

  search(query: string, limit = 50): BookmarkRecord[] {
    const clamped = Math.max(1, Math.min(200, Math.floor(Number.isFinite(limit) ? limit : 50)));
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    if (terms.length === 0) return this.list(clamped);
    // Query SQLite directly using literal substring matching on text fields and parsed json_each(tags_json)
    const whereClauses = terms.map(
      () => '(INSTR(LOWER(title || \' \' || url || \' \' || COALESCE(notes, \'\')), ?) > 0 OR EXISTS (SELECT 1 FROM json_each(mod_bookmarks.tags_json) WHERE INSTR(LOWER(value), ?) > 0))',
    );
    const params: Array<string | number> = [...terms.flatMap((t) => [t, t]), clamped];
    const rows = this.db.query<
      { id: string; url: string; title: string; notes: string | null; tags_json: string; created_at: number },
      Array<string | number>
    >(`SELECT * FROM mod_bookmarks WHERE ${whereClauses.join(' AND ')} ORDER BY created_at DESC LIMIT ?`).all(...params);
    return rows.map((r) => ({
      id: r.id,
      url: r.url,
      title: r.title,
      ...(r.notes !== null ? { notes: r.notes } : {}),
      tags: JSON.parse(r.tags_json) as string[],
      createdAt: r.created_at,
    }));
  }

  delete(id: string): boolean {
    return this.db.query('DELETE FROM mod_bookmarks WHERE id = ?').run(id).changes > 0;
  }
}

export function createBookmarksModule(db: Database): GoodVibesModule {
  let store: BookmarkStore | null = null;
  const getStore = (): BookmarkStore => {
    if (!store) store = new BookmarkStore(db);
    return store;
  };
  return defineModule({
    manifest: {
      id: 'mod-bookmarks',
      name: 'Bookmarks',
      version: '4.0.0-alpha.1',
      kind: 'tool-pack',
      description: 'Tagged research & reference bookmarks with credential-stripped URLs',
      capabilities: ['bookmarks.save', 'bookmarks.list', 'bookmarks.search', 'bookmarks.delete'],
    },
    setup(ctx) {
      getStore();
      ctx.registerRpc({
        method: 'bookmarks.save',
        riskClass: 'write',
        description: 'Save a bookmark',
        inputSchema: z.object({ url: z.string().min(1), title: z.string().trim().min(1), notes: z.string().optional(), tags: z.array(z.string()).optional() }),
        handler: async (p) => getStore().save(p),
      });
      ctx.registerRpc({
        method: 'bookmarks.list',
        riskClass: 'read',
        description: 'List bookmarks',
        inputSchema: z.object({ limit: z.number().int().positive().max(200).optional() }).optional(),
        handler: async (p) => ({ bookmarks: getStore().list(p?.limit ?? 100) }),
      });
      ctx.registerRpc({
        method: 'bookmarks.search',
        riskClass: 'read',
        description: 'Search bookmarks',
        inputSchema: z.object({ query: z.string(), limit: z.number().int().positive().max(200).optional() }),
        handler: async (p) => ({ bookmarks: getStore().search(p.query, p.limit ?? 50) }),
      });
      ctx.registerRpc({
        method: 'bookmarks.delete',
        riskClass: 'write',
        description: 'Delete a bookmark',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => ({ deleted: getStore().delete(p.id) }),
      });
      ctx.registerTool?.({
        name: 'bookmarks_save',
        description: 'Save a research or reference bookmark URL.',
        riskClass: 'write',
        inputSchema: z.object({ url: z.string().min(1), title: z.string().min(1), notes: z.string().optional(), tags: z.array(z.string()).optional() }),
        activityLabel: (i) => `Saving bookmark: ${(i as { title?: string }).title ?? ''}`,
        execute: async (i) => {
          const saved = getStore().save(i as { url: string; title: string; notes?: string; tags?: string[] });
          return { output: `Saved bookmark ${saved.id}: ${saved.title} (${saved.url})`, detail: saved.id };
        },
      });
      ctx.registerTool?.({
        name: 'bookmarks_search',
        description: 'Search saved bookmarks by keyword or tag.',
        riskClass: 'read',
        inputSchema: z.object({ query: z.string() }),
        activityLabel: (i) => `Searching bookmarks: ${(i as { query?: string }).query ?? ''}`,
        execute: async (i) => {
          const found = getStore().search((i as { query: string }).query, 20);
          return { output: found.map((b) => `- ${b.title}: ${b.url}`).join('\n') || '(no bookmarks)', detail: `${found.length} bookmarks` };
        },
      });
    },
  });
}
