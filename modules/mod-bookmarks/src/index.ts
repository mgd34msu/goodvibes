import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import { redactLocalText } from '@goodvibes/redaction';

export interface BookmarkExposurePort {
  isExposed(sessionId: string): boolean;
  hasAnyExposed(): boolean;
}

export interface BookmarkStoreOptions {
  readonly exposure?: BookmarkExposurePort | undefined;
  readonly isSessionExposed?: ((sessionId: string) => boolean) | undefined;
  readonly isNonOwnerSession?: ((sessionId: string) => boolean) | undefined;
}

export interface BookmarkRecord {
  readonly id: string;
  readonly url: string;
  readonly title: string;
  readonly notes?: string | undefined;
  readonly tags: readonly string[];
  readonly createdAt: number;
}

const SENSITIVE_QUERY_KEY_RE = /(?:token|secret|key|sig|code|auth|pass(?:word|wd)?|pwd|session|jsessionid|(?:^|[_-])sid(?:$|[_-])|jwt|bearer|cred(?:ential)?|cookie)/i;
const MAX_BOOKMARK_QUERY_CHARS = 2_000;
const MAX_BOOKMARK_SEARCH_TERMS = 24;
const MAX_BOOKMARK_URL_CHARS = 4_096;
const MAX_BOOKMARK_TITLE_CHARS = 512;
const MAX_BOOKMARK_NOTES_CHARS = 16_384;
const MAX_BOOKMARK_TAGS = 32;
const MAX_BOOKMARK_TAG_CHARS = 64;

function isSensitiveParamKey(rawKey: string): boolean {
  const trimmed = rawKey.trim();
  if (SENSITIVE_QUERY_KEY_RE.test(trimmed)) return true;
  try {
    const decoded = decodeURIComponent(trimmed);
    if (decoded !== trimmed && SENSITIVE_QUERY_KEY_RE.test(decoded)) return true;
  } catch {
    // ignore malformed percent-encoding
  }
  return false;
}

function scrubSemicolonParams(raw: string): string {
  if (!raw.includes(';')) return raw;
  const parts = raw.split(';');
  let changed = false;
  for (let i = 1; i < parts.length; i += 1) {
    const part = parts[i]!;
    const eqIdx = part.indexOf('=');
    if (eqIdx > 0) {
      const k = part.slice(0, eqIdx);
      if (isSensitiveParamKey(k)) {
        parts[i] = `${k}=[REDACTED]`;
        changed = true;
      }
    }
  }
  return changed ? parts.join(';') : raw;
}

function sanitizeBookmarkUrl(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length > MAX_BOOKMARK_URL_CHARS) {
    throw new Error(`Bookmark URL exceeds maximum length (${MAX_BOOKMARK_URL_CHARS} chars)`);
  }
  const parsed = new URL(trimmed);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Bookmark URL must use http:// or https:// (got ${parsed.protocol})`);
  }
  parsed.username = '';
  parsed.password = '';
  parsed.hash = '';
  // Scrub semicolon-delimited matrix parameters in path segments (e.g. `/app;jsessionid=SECRET/view`)
  if (parsed.pathname.includes(';')) {
    parsed.pathname = parsed.pathname
      .split('/')
      .map((seg) => scrubSemicolonParams(seg))
      .join('/');
  }
  // Scrub sensitive query parameters AND semicolon-delimited query values (e.g. `?a=1;token=SECRET`)
  const entries = [...parsed.searchParams.entries()];
  if (entries.length > 0) {
    parsed.search = '';
    for (const [key, value] of entries) {
      if (isSensitiveParamKey(key)) {
        parsed.searchParams.append(key, '[REDACTED]');
      } else {
        parsed.searchParams.append(key, scrubSemicolonParams(value));
      }
    }
  }
  return redactLocalText(parsed.toString());
}

function parseTagsJson(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string');
  } catch {
    return [];
  }
}

export class BookmarkStore {
  constructor(
    private readonly db: Database,
    private readonly options?: BookmarkStoreOptions,
  ) {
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

  private assertNotExposed(sessionId?: string): void {
    if (sessionId !== undefined) {
      const normalized = sessionId.trim();
      if (!normalized) {
        throw new Error('sessionId cannot be empty or whitespace-only.');
      }
      if (
        this.options?.exposure?.isExposed(normalized)
        || this.options?.isSessionExposed?.(normalized)
        || this.options?.isNonOwnerSession?.(normalized)
      ) {
        throw new Error(`Refused bookmark write from externally exposed or non-owner session "${normalized}" (prompt-injection protection).`);
      }
      return;
    }
    if (this.options?.isNonOwnerSession?.('')) {
      throw new Error('Refused bookmark write without sessionId: non-owner / fail-closed session policy active.');
    }
    if (this.options?.isSessionExposed?.('')) {
      throw new Error('Refused bookmark write without sessionId: exposed session policy active.');
    }
    if (this.options?.exposure?.hasAnyExposed()) {
      throw new Error('Refused bookmark write without sessionId while an active session has untrusted exposure — specify a clean sessionId or clear exposure first.');
    }
  }

  save(input: {
    readonly url: string;
    readonly title: string;
    readonly notes?: string | undefined;
    readonly tags?: readonly string[] | undefined;
    readonly sessionId?: string | undefined;
  }): BookmarkRecord {
    this.assertNotExposed(input.sessionId);
    const id = `bm_${randomUUID().slice(0, 10)}`;
    const url = sanitizeBookmarkUrl(input.url);
    const trimmedTitle = input.title.trim();
    if (!trimmedTitle) throw new Error('Bookmark title cannot be empty');
    if (trimmedTitle.length > MAX_BOOKMARK_TITLE_CHARS) {
      throw new Error(`Bookmark title exceeds maximum length (${MAX_BOOKMARK_TITLE_CHARS} chars)`);
    }
    const title = redactLocalText(trimmedTitle);
    if (!title) throw new Error('Bookmark title cannot be empty');
    if (input.notes !== undefined && input.notes.length > MAX_BOOKMARK_NOTES_CHARS) {
      throw new Error(`Bookmark notes exceed maximum length (${MAX_BOOKMARK_NOTES_CHARS} chars)`);
    }
    const notes = input.notes !== undefined ? redactLocalText(input.notes) : undefined;
    if (input.tags !== undefined && input.tags.length > MAX_BOOKMARK_TAGS) {
      throw new Error(`Bookmark tags exceed maximum count (${MAX_BOOKMARK_TAGS})`);
    }
    const tags = [...new Set(
      (input.tags ?? [])
        .map((t) => {
          const trimmedTag = t.trim();
          if (trimmedTag.length > MAX_BOOKMARK_TAG_CHARS) {
            throw new Error(`Bookmark tag exceeds maximum length (${MAX_BOOKMARK_TAG_CHARS} chars)`);
          }
          return redactLocalText(trimmedTag).toLowerCase();
        })
        .filter(Boolean),
    )];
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
      tags: parseTagsJson(r.tags_json),
      createdAt: r.created_at,
    }));
  }

  search(query: string, limit = 50): BookmarkRecord[] {
    const clamped = Math.max(1, Math.min(200, Math.floor(Number.isFinite(limit) ? limit : 50)));
    const boundedQuery = query.length > MAX_BOOKMARK_QUERY_CHARS ? query.slice(0, MAX_BOOKMARK_QUERY_CHARS) : query;
    const rawTerms = boundedQuery.toLowerCase().split(/\s+/).filter(Boolean);
    const terms: string[] = [];
    const seen = new Set<string>();
    for (const term of rawTerms) {
      if (seen.has(term)) continue;
      seen.add(term);
      terms.push(term);
      if (terms.length >= MAX_BOOKMARK_SEARCH_TERMS) break;
    }
    if (terms.length === 0) return this.list(clamped);
    // Query SQLite directly using literal substring matching on text fields and safely guarded
    // `json_valid(...)` before `json_each(tags_json)` so a single corrupt row can never crash search().
    const whereClauses = terms.map(
      () => "(INSTR(LOWER(title || ' ' || url || ' ' || COALESCE(notes, '')), ?) > 0 OR CASE WHEN json_valid(mod_bookmarks.tags_json) AND json_type(mod_bookmarks.tags_json) = 'array' THEN EXISTS (SELECT 1 FROM json_each(mod_bookmarks.tags_json) WHERE typeof(value) = 'text' AND INSTR(LOWER(value), ?) > 0) ELSE 0 END = 1)",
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
      tags: parseTagsJson(r.tags_json),
      createdAt: r.created_at,
    }));
  }

  delete(id: string, sessionId?: string): boolean {
    this.assertNotExposed(sessionId);
    return this.db.query('DELETE FROM mod_bookmarks WHERE id = ?').run(id).changes > 0;
  }
}

export function createBookmarksModule(
  db: Database,
  options?: BookmarkStoreOptions,
): GoodVibesModule {
  let store: BookmarkStore | null = null;
  let disposed = false;
  let generation = 0;
  const getStore = (): BookmarkStore => {
    if (!store) store = new BookmarkStore(db, options);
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
      disposed = false;
      generation += 1;
      const gen = generation;
      const activeStore = getStore();
      const assertActive = (): BookmarkStore => {
        if (disposed || gen !== generation || !store) {
          throw new Error('Bookmarks module disposed');
        }
        return activeStore;
      };
      const assertOwnerSession = (method: string, sessionId?: string): string | undefined => {
        if (sessionId !== undefined) {
          const trimmed = sessionId.trim();
          if (!trimmed) {
            throw new Error('sessionId cannot be empty or whitespace-only.');
          }
          if (options?.isNonOwnerSession?.(trimmed)) {
            throw new Error(
              `Refused ${method}: non-owner / peer-exposed session "${trimmed}" cannot access private owner bookmarks.`,
            );
          }
          return trimmed;
        }
        if (options?.isNonOwnerSession?.('')) {
          throw new Error(
            `Refused ${method}: non-owner / peer-exposed session "(unattributed)" cannot access private owner bookmarks.`,
          );
        }
        return undefined;
      };
      ctx.registerRpc({
        method: 'bookmarks.save',
        riskClass: 'admin',
        description: 'Save a bookmark',
        inputSchema: z.object({
          url: z.string().min(1).max(MAX_BOOKMARK_URL_CHARS),
          title: z.string().trim().min(1).max(MAX_BOOKMARK_TITLE_CHARS),
          notes: z.string().max(MAX_BOOKMARK_NOTES_CHARS).optional(),
          tags: z.array(z.string().max(MAX_BOOKMARK_TAG_CHARS)).max(MAX_BOOKMARK_TAGS).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          const sessionId = assertOwnerSession('bookmarks.save', p.sessionId);
          return assertActive().save({ ...p, ...(sessionId !== undefined ? { sessionId } : {}) });
        },
      });
      ctx.registerRpc({
        method: 'bookmarks.list',
        riskClass: 'admin',
        description: 'List bookmarks',
        inputSchema: z.object({
          limit: z.number().int().positive().max(200).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }).optional(),
        handler: async (p) => {
          assertOwnerSession('bookmarks.list', p?.sessionId);
          return { bookmarks: assertActive().list(p?.limit ?? 100) };
        },
      });
      ctx.registerRpc({
        method: 'bookmarks.search',
        riskClass: 'admin',
        description: 'Search bookmarks',
        inputSchema: z.object({
          query: z.string().max(MAX_BOOKMARK_QUERY_CHARS),
          limit: z.number().int().positive().max(200).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          assertOwnerSession('bookmarks.search', p.sessionId);
          return { bookmarks: assertActive().search(p.query, p.limit ?? 50) };
        },
      });
      ctx.registerRpc({
        method: 'bookmarks.delete',
        riskClass: 'admin',
        description: 'Delete a bookmark',
        inputSchema: z.object({
          id: z.string().min(1).max(128),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          const sessionId = assertOwnerSession('bookmarks.delete', p.sessionId);
          return { deleted: assertActive().delete(p.id, sessionId) };
        },
      });
      ctx.registerTool?.({
        name: 'bookmarks_save',
        description: 'Save a research or reference bookmark URL.',
        riskClass: 'write',
        inputSchema: z.object({
          url: z.string().min(1).max(MAX_BOOKMARK_URL_CHARS),
          title: z.string().trim().min(1).max(MAX_BOOKMARK_TITLE_CHARS),
          notes: z.string().max(MAX_BOOKMARK_NOTES_CHARS).optional(),
          tags: z.array(z.string().max(MAX_BOOKMARK_TAG_CHARS)).max(MAX_BOOKMARK_TAGS).optional(),
        }),
        activityLabel: (i) => redactLocalText(`Saving bookmark: ${(i as { title?: string }).title ?? ''}`).slice(0, 120),
        execute: async (i, toolCtx) => {
          const st = assertActive();
          const toolSessionId = toolCtx?.sessionId?.trim() ?? '';
          if (options?.isNonOwnerSession?.(toolSessionId)) {
            return {
              output: 'Refused bookmarks_save: non-owner / peer-exposed session cannot modify private owner bookmarks.',
              isError: true,
            };
          }
          const input = i as { url: string; title: string; notes?: string; tags?: string[] };
          const saved = st.save({
            ...input,
            ...(toolSessionId ? { sessionId: toolSessionId } : {}),
          });
          return { output: `Saved bookmark ${saved.id}: ${saved.title} (${saved.url})`, detail: saved.id };
        },
      });
      ctx.registerTool?.({
        name: 'bookmarks_search',
        description: 'Search saved bookmarks by keyword or tag.',
        riskClass: 'read',
        inputSchema: z.object({ query: z.string().max(MAX_BOOKMARK_QUERY_CHARS) }),
        activityLabel: (i) => redactLocalText(`Searching bookmarks: ${(i as { query?: string }).query ?? ''}`).slice(0, 120),
        execute: async (i, toolCtx) => {
          const st = assertActive();
          const toolSessionId = toolCtx?.sessionId?.trim() ?? '';
          if (options?.isNonOwnerSession?.(toolSessionId)) {
            return {
              output: 'Refused bookmarks_search: non-owner / peer-exposed session cannot read private owner bookmarks.',
              isError: true,
            };
          }
          const found = st.search((i as { query: string }).query, 20);
          return { output: found.map((b) => `- ${b.title}: ${b.url}`).join('\n') || '(no bookmarks)', detail: `${found.length} bookmarks` };
        },
      });
    },
    dispose() {
      disposed = true;
      generation += 1;
      store = null;
    },
  });
}
