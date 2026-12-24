import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  defineModule,
  foldedSearchTerms,
  foldSearchText,
  type GoodVibesModule,
  holdsEveryTerm,
  MOD_BOOKMARKS_DDL,
} from '@goodvibes/contracts';
import { dropLinkTracking, redactLink, redactLinksInText, redactLocalText } from '@goodvibes/redaction';

export interface BookmarkStoreOptions {
  readonly isNonOwnerSession?: ((sessionId: string) => boolean) | undefined;
  readonly isKnownSession?: ((sessionId: string) => boolean) | undefined;
  readonly resolveCallerSessionId?: (() => string | undefined) | undefined;
  readonly getExtraSecrets?: (() => readonly string[]) | undefined;
}

export interface BookmarkRecord {
  readonly id: string;
  readonly url: string;
  readonly title: string;
  readonly notes?: string | undefined;
  readonly tags: readonly string[];
  readonly createdAt: number;
}

const MAX_BOOKMARK_QUERY_CHARS = 2_000;
const MAX_BOOKMARK_SEARCH_TERMS = 24;
const MAX_BOOKMARK_URL_CHARS = 4_096;
const MAX_BOOKMARK_TITLE_CHARS = 512;
const MAX_BOOKMARK_NOTES_CHARS = 16_384;
const MAX_BOOKMARK_TAGS = 32;
const MAX_BOOKMARK_TAG_CHARS = 64;
const MAX_BOOKMARK_LIST_ROWS = 1_000;

interface BookmarkRow {
  readonly id: string;
  readonly url: string;
  readonly title: string;
  readonly notes: string | null;
  readonly tags_json: string;
  readonly created_at: number;
}

/** The link as it was saved, without the tracking parts: the bookmark has to open the same page again. */
function linkToKeep(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length > MAX_BOOKMARK_URL_CHARS) {
    throw new Error(`Bookmark URL exceeds maximum length (${MAX_BOOKMARK_URL_CHARS} chars)`);
  }
  const { protocol } = new URL(trimmed);
  if (protocol !== 'http:' && protocol !== 'https:') {
    throw new Error(`Bookmark URL must use http:// or https:// (got ${protocol})`);
  }
  // A pasted link can be broken over lines; browsers join it again, and so does URL
  return dropLinkTracking(trimmed.replace(/[\t\r\n]+/g, ''));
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

function holdsTerms(bookmark: BookmarkRecord, terms: readonly string[]): boolean {
  return holdsEveryTerm(foldSearchText([bookmark.title, bookmark.url, bookmark.notes ?? '', ...bookmark.tags].join('\n')), terms);
}

export class BookmarkStore {
  constructor(
    private readonly db: Database,
    private readonly options?: BookmarkStoreOptions,
  ) {
    this.db.exec(MOD_BOOKMARKS_DDL);
  }

  private hasSessionsTable(): boolean {
    try {
      const row = this.db.query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sessions'",
      ).get();
      return row !== null;
    } catch {
      return false;
    }
  }

  hasSessionVerifier(): boolean {
    return this.options?.isKnownSession !== undefined || this.hasSessionsTable();
  }

  isVerifiedSession(sessionId: string): boolean {
    if (this.options?.isKnownSession) {
      return Boolean(this.options.isKnownSession(sessionId));
    }
    if (this.hasSessionsTable()) {
      try {
        const row = this.db.query<{ status: string }, [string]>(
          'SELECT status FROM sessions WHERE id = ?',
        ).get(sessionId);
        return row !== null && row.status !== 'closed';
      } catch {
        return false;
      }
    }
    return false;
  }

  private assertWritable(sessionId?: string): void {
    const normalized = sessionId !== undefined ? sessionId.trim() : undefined;
    if (sessionId !== undefined && !normalized) {
      throw new Error('sessionId cannot be empty or whitespace-only.');
    }
    const callerSessionId = this.options?.resolveCallerSessionId?.()?.trim() || undefined;
    if (callerSessionId !== undefined && normalized !== undefined && normalized !== callerSessionId) {
      throw new Error(`Refused bookmark write: sessionId "${normalized}" does not match caller session "${callerSessionId}".`);
    }
    const effectiveSessionId = normalized ?? callerSessionId;
    if (effectiveSessionId) {
      if (this.options?.isNonOwnerSession?.(effectiveSessionId)) {
        throw new Error(`Refused bookmark write from non-owner session "${effectiveSessionId}" (prompt-injection protection).`);
      }
      if (this.hasSessionVerifier() && !this.isVerifiedSession(effectiveSessionId)) {
        throw new Error(`Refused bookmark write: unknown or closed sessionId "${effectiveSessionId}".`);
      }
      return;
    }
    if (this.options?.isNonOwnerSession?.('')) {
      throw new Error('Refused bookmark write without sessionId: non-owner / fail-closed session policy active.');
    }
  }

  private extraSecrets(): readonly string[] | undefined {
    return this.options?.getExtraSecrets?.();
  }

  private redactText(record: BookmarkRecord, extraSecrets?: readonly string[]): BookmarkRecord {
    if (!extraSecrets || extraSecrets.length === 0) return record;
    return {
      ...record,
      title: redactLocalText(record.title, extraSecrets),
      ...(record.notes !== undefined ? { notes: redactLocalText(record.notes, extraSecrets) } : {}),
      tags: record.tags.map((t) => redactLocalText(t, extraSecrets)),
    };
  }

  save(input: {
    readonly url: string;
    readonly title: string;
    readonly notes?: string | undefined;
    readonly tags?: readonly string[] | undefined;
    readonly sessionId?: string | undefined;
  }): BookmarkRecord {
    this.assertWritable(input.sessionId);
    const extraSecrets = this.extraSecrets();
    const id = `bm_${randomUUID().slice(0, 10)}`;
    const url = linkToKeep(input.url);
    const trimmedTitle = input.title.trim();
    if (!trimmedTitle) throw new Error('Bookmark title cannot be empty');
    if (trimmedTitle.length > MAX_BOOKMARK_TITLE_CHARS) {
      throw new Error(`Bookmark title exceeds maximum length (${MAX_BOOKMARK_TITLE_CHARS} chars)`);
    }
    const title = redactLinksInText(trimmedTitle, extraSecrets);
    if (!title) throw new Error('Bookmark title cannot be empty');
    if (input.notes !== undefined && input.notes.length > MAX_BOOKMARK_NOTES_CHARS) {
      throw new Error(`Bookmark notes exceed maximum length (${MAX_BOOKMARK_NOTES_CHARS} chars)`);
    }
    const notes = input.notes !== undefined ? redactLinksInText(input.notes, extraSecrets) : undefined;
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
          return redactLinksInText(trimmedTag, extraSecrets).toLowerCase();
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
    return this.page('', limit).bookmarks;
  }

  search(query: string, limit = 50): BookmarkRecord[] {
    return this.page(query, limit).bookmarks;
  }

  /** The bookmarks that hold every word of the query, the last saved first. */
  private matches(terms: readonly string[]): BookmarkRecord[] {
    // Compared here and not in SQL: SQLite's LOWER knows only the letters A to Z
    return this.db.query<BookmarkRow, []>('SELECT * FROM mod_bookmarks ORDER BY created_at DESC, rowid DESC').all()
      .map(rowToBookmark)
      .filter((bookmark) => holdsTerms(bookmark, terms));
  }

  /** One page of the bookmarks for the person's own screens, with whole links, and how many there are in all. */
  page(query: string, limit: number, offset = 0): { bookmarks: BookmarkRecord[]; total: number } {
    const rowCount = Math.max(1, Math.min(MAX_BOOKMARK_LIST_ROWS, Math.floor(Number.isFinite(limit) ? limit : 100)));
    const terms = searchTerms(query);
    let bookmarks: BookmarkRecord[];
    let total: number;
    if (terms.length === 0) {
      total = this.db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM mod_bookmarks').get()?.c ?? 0;
      bookmarks = this.db.query<BookmarkRow, [number, number]>(
        'SELECT * FROM mod_bookmarks ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?',
      ).all(rowCount, offset).map(rowToBookmark);
    } else {
      const found = this.matches(terms);
      total = found.length;
      bookmarks = found.slice(offset, offset + rowCount);
    }
    const extraSecrets = this.extraSecrets();
    return { bookmarks: bookmarks.map((b) => this.redactText(b, extraSecrets)), total };
  }

  /**
   * The bookmarks for an agent: without the sign-in data of their links. A bookmark that holds the words
   * only there is left out, so that a search can't be used to guess that data.
   */
  searchForAgent(query: string, limit: number): BookmarkRecord[] {
    const terms = searchTerms(query);
    const candidates = terms.length === 0 ? this.list(limit) : this.matches(terms);
    const extraSecrets = this.extraSecrets();
    const found: BookmarkRecord[] = [];
    for (const candidate of candidates) {
      if (found.length >= limit) break;
      const bookmark = bookmarkForAgent(candidate, extraSecrets);
      if (holdsTerms(bookmark, terms)) found.push(bookmark);
    }
    return found;
  }

  delete(id: string, sessionId?: string): boolean {
    this.assertWritable(sessionId);
    return this.db.query('DELETE FROM mod_bookmarks WHERE id = ?').run(id).changes > 0;
  }
}

function searchTerms(query: string): readonly string[] {
  return foldedSearchTerms(query.slice(0, MAX_BOOKMARK_QUERY_CHARS), MAX_BOOKMARK_SEARCH_TERMS);
}

function rowToBookmark(row: BookmarkRow): BookmarkRecord {
  return {
    id: row.id,
    url: row.url,
    title: row.title,
    ...(row.notes !== null ? { notes: row.notes } : {}),
    tags: parseTagsJson(row.tags_json),
    createdAt: row.created_at,
  };
}

/** A bookmark as it may reach a model, a log or an event. */
function bookmarkForAgent(bookmark: BookmarkRecord, extraSecrets?: readonly string[]): BookmarkRecord {
  return {
    ...bookmark,
    url: redactLink(bookmark.url, extraSecrets) ?? '[REDACTED_URL]',
    title: redactLinksInText(bookmark.title, extraSecrets),
    ...(bookmark.notes !== undefined ? { notes: redactLinksInText(bookmark.notes, extraSecrets) } : {}),
    tags: bookmark.tags.map((tag) => redactLinksInText(tag, extraSecrets)),
  };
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
      version: '4.3.0',
      kind: 'tool-pack',
      description: 'Tagged research & reference bookmarks; agents see their links without sign-in data',
      capabilities: ['bookmarks.save', 'bookmarks.list', 'bookmarks.search', 'bookmarks.delete'],
    },
    setup(ctx) {
      const storageNs = ctx.getStorageNamespace?.();
      storageNs?.registerOwnedTables(['mod_bookmarks']);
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
        const trimmed = sessionId !== undefined ? sessionId.trim() : undefined;
        if (sessionId !== undefined && !trimmed) {
          throw new Error('sessionId cannot be empty or whitespace-only.');
        }
        const callerSessionId = options?.resolveCallerSessionId?.()?.trim() || undefined;
        if (callerSessionId !== undefined && trimmed !== undefined && trimmed !== callerSessionId) {
          throw new Error(`Refused ${method}: sessionId "${trimmed}" does not match caller session "${callerSessionId}".`);
        }
        const effectiveSessionId = trimmed ?? callerSessionId;
        if (effectiveSessionId) {
          if (options?.isNonOwnerSession?.(effectiveSessionId)) {
            throw new Error(
              `Refused ${method}: non-owner / peer-exposed session "${effectiveSessionId}" cannot access private owner bookmarks.`,
            );
          }
          const active = assertActive();
          if (active.hasSessionVerifier() && !active.isVerifiedSession(effectiveSessionId)) {
            throw new Error(`Refused ${method}: unknown or closed sessionId "${effectiveSessionId}".`);
          }
          return effectiveSessionId;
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
          limit: z.number().int().positive().max(MAX_BOOKMARK_LIST_ROWS).optional(),
          offset: z.number().int().nonnegative().optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }).optional(),
        handler: async (p) => {
          assertOwnerSession('bookmarks.list', p?.sessionId);
          return assertActive().page('', p?.limit ?? 100, p?.offset);
        },
      });
      ctx.registerRpc({
        method: 'bookmarks.search',
        riskClass: 'admin',
        description: 'Search bookmarks',
        inputSchema: z.object({
          query: z.string().max(MAX_BOOKMARK_QUERY_CHARS),
          limit: z.number().int().positive().max(MAX_BOOKMARK_LIST_ROWS).optional(),
          offset: z.number().int().nonnegative().optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          assertOwnerSession('bookmarks.search', p.sessionId);
          return assertActive().page(p.query, p.limit ?? 50, p.offset);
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
        activityLabel: (i) => redactLinksInText(`Saving bookmark: ${(i as { title?: string }).title ?? ''}`, options?.getExtraSecrets?.()).slice(0, 120),
        execute: async (i, toolCtx) => {
          const st = assertActive();
          const toolSessionId = toolCtx?.sessionId?.trim() ?? '';
          const callerSessionId = options?.resolveCallerSessionId?.()?.trim() ?? '';
          if (callerSessionId && toolSessionId && toolSessionId !== callerSessionId) {
            return {
              output: `Refused bookmarks_save: sessionId "${toolSessionId}" does not match caller session "${callerSessionId}".`,
              isError: true,
            };
          }
          const effectiveSessionId = toolSessionId || callerSessionId;
          if (options?.isNonOwnerSession?.(effectiveSessionId)) {
            return {
              output: 'Refused bookmarks_save: non-owner / peer-exposed session cannot modify private owner bookmarks.',
              isError: true,
            };
          }
          const input = i as { url: string; title: string; notes?: string; tags?: string[] };
          const saved = bookmarkForAgent(st.save({
            ...input,
            ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
          }), options?.getExtraSecrets?.());
          return { output: `Saved bookmark ${saved.id}: ${saved.title} (${saved.url})`, detail: saved.id };
        },
      });
      ctx.registerTool?.({
        name: 'bookmarks_search',
        description: 'Search saved bookmarks by keyword or tag.',
        riskClass: 'read',
        inputSchema: z.object({ query: z.string().max(MAX_BOOKMARK_QUERY_CHARS) }),
        activityLabel: (i) => redactLinksInText(`Searching bookmarks: ${(i as { query?: string }).query ?? ''}`, options?.getExtraSecrets?.()).slice(0, 120),
        execute: async (i, toolCtx) => {
          const st = assertActive();
          const toolSessionId = toolCtx?.sessionId?.trim() ?? '';
          const callerSessionId = options?.resolveCallerSessionId?.()?.trim() ?? '';
          if (callerSessionId && toolSessionId && toolSessionId !== callerSessionId) {
            return {
              output: `Refused bookmarks_search: sessionId "${toolSessionId}" does not match caller session "${callerSessionId}".`,
              isError: true,
            };
          }
          const effectiveSessionId = toolSessionId || callerSessionId;
          if (options?.isNonOwnerSession?.(effectiveSessionId)) {
            return {
              output: 'Refused bookmarks_search: non-owner / peer-exposed session cannot read private owner bookmarks.',
              isError: true,
            };
          }
          if (effectiveSessionId && st.hasSessionVerifier() && !st.isVerifiedSession(effectiveSessionId)) {
            return {
              output: `Refused bookmarks_search: unknown or closed sessionId "${effectiveSessionId}".`,
              isError: true,
            };
          }
          const found = st.searchForAgent((i as { query: string }).query, 20);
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
