/** The web pages that were saved, which the web app calls bookmarks: how the apps look for, save, change and delete them. */
import type { ProgramRpcCall } from './program-models.ts';

export const BOOKMARKS_MODULE = 'mod-bookmarks';

export interface BookmarkItem {
  readonly id: string;
  readonly title: string;
  readonly url: string;
  readonly notes?: string | undefined;
  readonly tags: readonly string[];
}

/** What stands in the fields for one. */
export interface TypedBookmark {
  readonly title: string;
  readonly url: string;
  readonly notes: string;
  /** With commas between them. */
  readonly tags: string;
}

export const NEW_BOOKMARK: TypedBookmark = { title: '', url: '', notes: '', tags: '' };

const tagsIn = (typed: string): string[] => typed.split(',').map((tag) => tag.trim()).filter(Boolean);

export const typedBookmark = ({ title, url, notes = '', tags }: BookmarkItem): TypedBookmark => ({ title, url, notes, tags: tags.join(', ') });

/** Only what was changed: the rest can have been changed elsewhere meanwhile. */
export function bookmarkChanges(bookmark: BookmarkItem, { title, url, notes, tags }: TypedBookmark): Partial<Omit<BookmarkItem, 'id'>> {
  const before = typedBookmark(bookmark);
  return {
    ...(title === before.title ? {} : { title: title.trim() }),
    ...(url === before.url ? {} : { url: url.trim() }),
    ...(notes === before.notes ? {} : { notes: notes.trim() }),
    ...(tags === before.tags ? {} : { tags: tagsIn(tags) }),
  };
}

/** Some of those with all words of the search in them, or of all, and how many there are. */
export async function loadBookmarks(
  call: ProgramRpcCall,
  { query, limit, offset }: { readonly query: string; readonly limit: number; readonly offset: number },
): Promise<{ readonly items: readonly BookmarkItem[]; readonly total: number }> {
  const { bookmarks, total } = await (query ? call('bookmarks.search', { query, limit, offset }) : call('bookmarks.list', { limit, offset })) as {
    readonly bookmarks: readonly BookmarkItem[];
    readonly total: number;
  };
  return { items: bookmarks, total };
}

export const saveBookmark = (call: ProgramRpcCall, { title, url, notes, tags }: TypedBookmark): Promise<BookmarkItem> =>
  call('bookmarks.save', { title: title.trim(), url: url.trim(), ...(notes.trim() ? { notes } : {}), tags: tagsIn(tags) }) as Promise<BookmarkItem>;

export const changeBookmark = (call: ProgramRpcCall, bookmark: BookmarkItem, typed: TypedBookmark): Promise<BookmarkItem> =>
  call('bookmarks.update', { id: bookmark.id, ...bookmarkChanges(bookmark, typed) }) as Promise<BookmarkItem>;

export const deleteBookmark = async (call: ProgramRpcCall, { id }: Pick<BookmarkItem, 'id'>): Promise<void> => {
  await call('bookmarks.delete', { id });
};
