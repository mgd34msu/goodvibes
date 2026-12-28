import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  chatsOf,
  defineModule,
  firstChars,
  foldedSearchTerms,
  foldSearchText,
  type GoodVibesModule,
  holdsEveryTerm,
  MOD_BOOKMARKS_DDL,
  shortTitle,
  textPiece,
} from '@goodvibes/contracts';
import { dropLinkTracking } from '@goodvibes/redaction';
import { Pace } from '@goodvibes/sandbox';
import { placeInEntry } from '@goodvibes/tools-core';

export interface BookmarkStoreOptions {
  readonly isNonOwnerSession?: ((sessionId: string) => boolean) | undefined;
  readonly isKnownSession?: ((sessionId: string) => boolean) | undefined;
  readonly resolveCallerSessionId?: (() => string | undefined) | undefined;
}

export interface BookmarkRecord {
  readonly id: string;
  readonly url: string;
  readonly title: string;
  readonly notes?: string | undefined;
  readonly tags: readonly string[];
  readonly createdAt: number;
}

export interface BookmarkChanges {
  readonly url?: string | undefined;
  readonly title?: string | undefined;
  /** An empty one is taken away. */
  readonly notes?: string | undefined;
  /** All of them, also those that stay. */
  readonly tags?: readonly string[] | undefined;
}

const MAX_BOOKMARK_LIST_ROWS = 1_000;
/** So many are read and compared at once by a search. */
const COMPARED_AT_ONCE = 100;
/** So many the agent gets in one answer, as long as they fit into it. */
const AGENT_LIST_ROWS = 20;
const AGENT_ANSWER_CHARS = 12_000;
/** So much of each note stands in such an answer. */
const AGENT_NOTE_CHARS = 1_000;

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
  if (!trimmed) throw new Error('The address of the page is missing.');
  const protocol = URL.canParse(trimmed) ? new URL(trimmed).protocol : '';
  if (protocol !== 'http:' && protocol !== 'https:') {
    throw new Error(`"${shortTitle(trimmed, 200)}" is not the address of a web page. Write it whole, such as https://example.com/page.`);
  }
  // A pasted link can be broken over lines; browsers join it again, and so does URL
  return dropLinkTracking(trimmed.replace(/[\t\r\n]+/g, ''));
}

function titleToKeep(raw: string): string {
  const title = raw.trim();
  if (!title) throw new Error('The bookmark needs a title.');
  return title;
}

const tagsToKeep = (tags: readonly string[]): string[] => [...new Set(tags.map((tag) => tag.trim().toLowerCase()).filter(Boolean))];

function parseTagsJson(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string');
  } catch {
    return [];
  }
}

/** The words of a search. When a link in it has tracking parts, once more without them, as a bookmark keeps it. */
function searchedTerms(query: string): readonly (readonly string[])[] {
  const words = query.split(/\s+/);
  const asKept = words.map((word) => (/^https?:\/\//i.test(word) ? dropLinkTracking(word) : word));
  return [...new Set([words.join(' '), asKept.join(' ')])].map((text) => foldedSearchTerms(text, Infinity));
}

function isFoundBy(bookmark: BookmarkRecord, searches: readonly (readonly string[])[]): boolean {
  const text = foldSearchText([bookmark.title, bookmark.url, bookmark.notes ?? '', ...bookmark.tags].join('\n'));
  return searches.some((terms) => holdsEveryTerm(text, terms));
}

export class BookmarkStore {
  /** Called when a bookmark comes, goes or is changed. */
  onListChanged: (() => void) | undefined;
  /** Which chats may use the bookmarks. */
  readonly chats: ReturnType<typeof chatsOf>;

  constructor(
    private readonly db: Database,
    options?: BookmarkStoreOptions,
  ) {
    this.db.exec(MOD_BOOKMARKS_DDL);
    this.chats = chatsOf({ ...options, isKnownSession: options?.isKnownSession ?? ((id) => this.isKnownInDb(id)) }, 'your bookmarks');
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

  private isKnownInDb(sessionId: string): boolean {
    if (!this.hasSessionsTable()) return true;
    try {
      const row = this.db.query<{ status: string }, [string]>(
        'SELECT status FROM sessions WHERE id = ?',
      ).get(sessionId);
      return row !== null && row.status !== 'closed';
    } catch {
      return false;
    }
  }

  save(input: {
    readonly url: string;
    readonly title: string;
    readonly notes?: string | undefined;
    readonly tags?: readonly string[] | undefined;
    readonly sessionId?: string | undefined;
  }): BookmarkRecord {
    this.chats.ofCall(input.sessionId);
    const id = `bm_${randomUUID().slice(0, 10)}`;
    const url = linkToKeep(input.url);
    const title = titleToKeep(input.title);
    const notes = input.notes?.trim();
    const tags = tagsToKeep(input.tags ?? []);
    const createdAt = Date.now();
    this.db.query(
      'INSERT INTO mod_bookmarks (id, url, title, notes, tags_json, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(id, url, title, notes ?? null, JSON.stringify(tags), createdAt);
    this.onListChanged?.();
    return { id, url, title, ...(notes !== undefined ? { notes } : {}), tags, createdAt };
  }

  /** Changes what is given and leaves the rest as it is, also its place in the list. */
  update(id: string, changes: BookmarkChanges, sessionId?: string): BookmarkRecord {
    this.chats.ofCall(sessionId);
    const before = this.get(id);
    if (!before) throw new Error('This bookmark is no longer there.');
    const url = changes.url === undefined ? before.url : linkToKeep(changes.url);
    const title = changes.title === undefined ? before.title : titleToKeep(changes.title);
    const notes = changes.notes === undefined ? before.notes : changes.notes.trim();
    const tags = changes.tags === undefined ? before.tags : tagsToKeep(changes.tags);
    this.db.query('UPDATE mod_bookmarks SET url = ?, title = ?, notes = ?, tags_json = ? WHERE id = ?')
      .run(url, title, notes || null, JSON.stringify(tags), id);
    this.onListChanged?.();
    return { id, url, title, ...(notes ? { notes } : {}), tags, createdAt: before.createdAt };
  }

  /** The last saved first. */
  list(limit = 100, offset = 0): BookmarkRecord[] {
    // Sorted without the notes, which can be long
    return this.db.query<BookmarkRow, [number, number]>(
      `SELECT * FROM mod_bookmarks
       WHERE rowid IN (SELECT rowid FROM mod_bookmarks ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?)
       ORDER BY created_at DESC, rowid DESC`,
    ).all(limit, offset).map(rowToBookmark);
  }

  get(id: string): BookmarkRecord | undefined {
    return this.withIds([id])[0];
  }

  /** Those that are there, the last saved first. */
  private withIds(ids: readonly string[]): BookmarkRecord[] {
    return this.db.query<BookmarkRow, [string]>(
      'SELECT * FROM mod_bookmarks WHERE id IN (SELECT value FROM json_each(?)) ORDER BY created_at DESC, rowid DESC',
    ).all(JSON.stringify(ids)).map(rowToBookmark);
  }

  /** The IDs of the bookmarks that hold every word of one of the searches, the last saved first. Everything else goes on in between. */
  private async idsFoundBy(searches: readonly (readonly string[])[], signal: AbortSignal | undefined): Promise<readonly string[]> {
    const all = this.db.query<{ id: string }, []>('SELECT id FROM mod_bookmarks ORDER BY created_at DESC, rowid DESC').all().map(({ id }) => id);
    const found: string[] = [];
    const pace = new Pace();
    for (let from = 0; from < all.length; from += COMPARED_AT_ONCE) {
      if (pace.isDue()) await pace.rest();
      signal?.throwIfAborted();
      // Compared here and not in SQL: SQLite's LOWER knows only the letters A to Z
      for (const bookmark of this.withIds(all.slice(from, from + COMPARED_AT_ONCE))) {
        if (isFoundBy(bookmark, searches)) found.push(bookmark.id);
      }
    }
    return found;
  }

  /** One page of the bookmarks that hold every word of the query, or of all when it has none, and how many there are on all pages. */
  async page(
    query: string,
    limit: number,
    offset = 0,
    signal?: AbortSignal,
  ): Promise<{ readonly bookmarks: readonly BookmarkRecord[]; readonly total: number }> {
    if (!query.trim()) {
      const total = this.db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM mod_bookmarks').get()?.c ?? 0;
      return { bookmarks: this.list(limit, offset), total };
    }
    const found = await this.idsFoundBy(searchedTerms(query), signal);
    return { bookmarks: this.withIds(found.slice(offset, offset + limit)), total: found.length };
  }

  delete(id: string, sessionId?: string): boolean {
    this.chats.ofCall(sessionId);
    const isDeleted = this.db.query('DELETE FROM mod_bookmarks WHERE id = ?').run(id).changes > 0;
    if (isDeleted) this.onListChanged?.();
    return isDeleted;
  }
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

/** A bookmark as the agent reads it, and where its note begins in that. */
function forAgent({ id, title, url, tags, notes }: BookmarkRecord): { readonly text: string; readonly noteAt: number } {
  const head = `[${id}] ${title}: ${url}${tags.length > 0 ? `\nTags: ${tags.join(', ')}` : ''}${notes ? '\nNote: ' : ''}`;
  return { text: `${head}${notes ?? ''}`, noteAt: head.length };
}

/** The same among others: of a long note the part that fits the search. */
function inAgentList(bookmark: BookmarkRecord, query: string): string {
  const { text, noteAt } = forAgent(bookmark);
  const goOn = (next: number): string => `The rest: id ${bookmark.id}, offset ${next}.`;
  if (noteAt > AGENT_ANSWER_CHARS - AGENT_NOTE_CHARS) return textPiece(text, 0, AGENT_ANSWER_CHARS, goOn);
  const note = text.slice(noteAt);
  if (note.length <= AGENT_NOTE_CHARS) return text;
  return `${text.slice(0, noteAt)}${textPiece(text, noteAt + placeInEntry(note, query, AGENT_NOTE_CHARS), AGENT_NOTE_CHARS, goOn)}`;
}

function agentList(
  { bookmarks, total }: { readonly bookmarks: readonly BookmarkRecord[]; readonly total: number },
  query: string,
  offset: number,
): { readonly output: string; readonly detail: string } {
  if (bookmarks.length === 0) {
    const none = query.trim() ? 'No bookmark holds all these words.' : 'There are no bookmarks.';
    return { output: total > 0 ? `No more bookmarks, there are ${total}.` : none, detail: '0 bookmarks' };
  }
  const lines: string[] = [];
  let room = AGENT_ANSWER_CHARS;
  for (const bookmark of bookmarks) {
    const line = `- ${inAgentList(bookmark, query)}`;
    // It comes now, or with the next call
    if (lines.length > 0 && line.length > room) break;
    lines.push(line);
    room -= line.length;
  }
  const next = offset + lines.length;
  const place = `Bookmarks ${offset + 1}-${next} of ${total}, the last saved first.`;
  return {
    output: [next < total ? `${place} The next ones: offset ${next}.` : place, ...lines].join('\n'),
    detail: lines.length < total ? `${offset + 1}-${next} of ${total} bookmarks` : total === 1 ? '1 bookmark' : `${total} bookmarks`,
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
      version: '4.4.0',
      kind: 'tool-pack',
      description: 'Tagged research & reference bookmarks',
      capabilities: ['bookmarks.save', 'bookmarks.update', 'bookmarks.list', 'bookmarks.search', 'bookmarks.delete'],
    },
    setup(ctx) {
      const storageNs = ctx.getStorageNamespace?.();
      storageNs?.registerOwnedTables(['mod_bookmarks']);
      disposed = false;
      generation += 1;
      const gen = generation;
      const activeStore = getStore();
      activeStore.onListChanged = () => ctx.listChanged?.('bookmarks');
      const assertActive = (): BookmarkStore => {
        if (disposed || gen !== generation || !store) {
          throw new Error('The bookmarks were switched off meanwhile, or GoodVibes stopped.');
        }
        return activeStore;
      };
      const { chats } = activeStore;
      ctx.registerRpc({
        method: 'bookmarks.save',
        riskClass: 'admin',
        description: 'Save a bookmark',
        inputSchema: z.object({
          url: z.string(),
          title: z.string(),
          notes: z.string().optional(),
          tags: z.array(z.string()).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          const sessionId = chats.ofCall(p.sessionId);
          return assertActive().save({ ...p, ...(sessionId !== undefined ? { sessionId } : {}) });
        },
      });
      ctx.registerRpc({
        method: 'bookmarks.update',
        riskClass: 'admin',
        description: 'Change the address, title, note or tags of a bookmark',
        inputSchema: z.object({
          id: z.string().min(1).max(128),
          url: z.string().optional(),
          title: z.string().optional(),
          notes: z.string().optional(),
          tags: z.array(z.string()).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async ({ id, sessionId, ...changes }) => assertActive().update(id, changes, sessionId),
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
          chats.ofCall(p?.sessionId);
          return assertActive().page('', p?.limit ?? 100, p?.offset);
        },
      });
      ctx.registerRpc({
        method: 'bookmarks.search',
        riskClass: 'admin',
        description: 'Search bookmarks',
        inputSchema: z.object({
          query: z.string(),
          limit: z.number().int().positive().max(MAX_BOOKMARK_LIST_ROWS).optional(),
          offset: z.number().int().nonnegative().optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p, call) => {
          chats.ofCall(p.sessionId);
          return assertActive().page(p.query, p.limit ?? 50, p.offset, call?.signal);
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
          const sessionId = chats.ofCall(p.sessionId);
          return { deleted: assertActive().delete(p.id, sessionId) };
        },
      });
      ctx.registerTool?.({
        name: 'bookmarks_save',
        description: 'Save a research or reference bookmark URL.',
        riskClass: 'write',
        inputSchema: z.object({
          url: z.string(),
          title: z.string(),
          notes: z.string().optional(),
          tags: z.array(z.string()).optional(),
        }),
        activityLabel: (i) => firstChars(`Saving bookmark: ${(i as { title?: string }).title ?? ''}`, 120),
        execute: async (i, toolCtx) => {
          const st = assertActive();
          const from = chats.ofTool(toolCtx?.sessionId);
          if (from.refusal !== undefined) return { output: from.refusal, isError: true };
          const input = i as { url: string; title: string; notes?: string; tags?: string[] };
          const saved = st.save({ ...input, sessionId: from.sessionId });
          return { output: `Saved bookmark ${saved.id}: ${saved.title} (${saved.url})`, detail: saved.id };
        },
      });
      ctx.registerTool?.({
        name: 'bookmarks_search',
        description: 'Search saved bookmarks by words from their titles, links, tags and notes, or list all without a query, the last saved first. '
          + 'The answer says how many there are; offset goes on after those already seen. Of a long note comes the part that fits the query: id reads a bookmark whole.',
        riskClass: 'read',
        inputSchema: z.object({
          query: z.string().optional(),
          offset: z.number().int().nonnegative().optional(),
          id: z.string().optional().describe('Read this bookmark instead of searching; offset then counts its characters'),
        }),
        activityLabel: (i) => {
          const { query, id } = i as { query?: string; id?: string };
          if (id?.trim()) return 'Reading a bookmark';
          return query?.trim() ? firstChars(`Searching bookmarks: ${query}`, 120) : 'Listing bookmarks';
        },
        execute: async (i, toolCtx) => {
          const st = assertActive();
          const { refusal } = chats.ofTool(toolCtx?.sessionId);
          if (refusal !== undefined) return { output: refusal, isError: true };
          const { query = '', offset = 0, id } = i as { query?: string; offset?: number; id?: string };
          const wanted = id?.trim();
          if (wanted) {
            const bookmark = st.get(wanted);
            if (!bookmark) return { output: `There is no bookmark with the id ${wanted}.`, isError: true };
            return { output: textPiece(forAgent(bookmark).text, offset, AGENT_ANSWER_CHARS), detail: shortTitle(bookmark.title, 120) };
          }
          return agentList(await st.page(query, AGENT_LIST_ROWS, offset, toolCtx?.signal), query, offset);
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
