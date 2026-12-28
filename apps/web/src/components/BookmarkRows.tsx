/** The saved bookmarks of the library: opening one, changing it in its row, and deleting it. */
import { memo } from 'react';
import { Pencil, Trash2 } from 'lucide-react';
import { openExternalUrl } from '../lib/desktop-actions.ts';
import { ListParts } from './ListParts.tsx';
import { LongText } from './LongText.tsx';

export interface BookmarkItem {
  readonly id: string;
  readonly title: string;
  readonly url: string;
  readonly notes?: string | undefined;
  readonly tags: readonly string[];
}

/** What stands in the fields for a bookmark. */
export interface TypedBookmark {
  readonly title: string;
  readonly url: string;
  readonly notes: string;
  readonly tags: string;
}
export const NEW_BOOKMARK: TypedBookmark = { title: '', url: '', notes: '', tags: '' };

/** What is typed for a saved bookmark, which is kept as it was when that began. */
export interface BookmarkEdit {
  readonly bookmark: BookmarkItem;
  readonly typed: TypedBookmark;
}
/** Those that are open, by the ID of the bookmark. */
export type BookmarkEdits = Readonly<Record<string, BookmarkEdit>>;

/** A note that is longer is folded, so that the other bookmarks stay within reach. */
const NOTE_CHARS = 400;

export const tagsIn = (typed: string): string[] => typed.split(',').map((tag) => tag.trim()).filter(Boolean);
export const editOfBookmark = (bookmark: BookmarkItem): BookmarkEdit => {
  const { title, url, notes = '', tags } = bookmark;
  return { bookmark, typed: { title, url, notes, tags: tags.join(', ') } };
};
/** Only what was changed: the rest can have been changed elsewhere meanwhile. */
export function changesIn({ bookmark, typed: { title, url, notes, tags } }: BookmarkEdit): Partial<Omit<BookmarkItem, 'id'>> {
  const { typed: before } = editOfBookmark(bookmark);
  return {
    ...(title === before.title ? {} : { title: title.trim() }),
    ...(url === before.url ? {} : { url: url.trim() }),
    ...(notes === before.notes ? {} : { notes: notes.trim() }),
    ...(tags === before.tags ? {} : { tags: tagsIn(tags) }),
  };
}
export const isBookmarkTouched = (edit: BookmarkEdit): boolean => Object.keys(changesIn(edit)).length > 0;

/** What stays open once `sent` is saved: nothing, unless more was typed meanwhile. */
export function bookmarkEditsAfter(edits: BookmarkEdits, sent: BookmarkEdit, saved: BookmarkItem): BookmarkEdits {
  const { [saved.id]: now, ...others } = edits;
  // Each letter that is typed makes another one
  if (!now || now.typed === sent.typed) return others;
  return { ...edits, [saved.id]: { ...now, bookmark: saved } };
}

export function BookmarkFields({ typed, isBegun, onType }: {
  readonly typed: TypedBookmark;
  /** Its form was opened with a press just now. */
  readonly isBegun?: boolean | undefined;
  readonly onType: (typed: TypedBookmark) => void;
}) {
  return (
    <>
      <input className="gv-input" autoFocus={isBegun} aria-label="Title" placeholder="Title" value={typed.title} onChange={(e) => onType({ ...typed, title: e.target.value })} />
      <input className="gv-input" aria-label="Address" placeholder="https://..." value={typed.url} onChange={(e) => onType({ ...typed, url: e.target.value })} />
      <textarea className="gv-input" rows={3} aria-label="Note" placeholder="Note, if you like" value={typed.notes} onChange={(e) => onType({ ...typed, notes: e.target.value })} />
      <input className="gv-input" aria-label="Tags" placeholder="Tags with commas between them" value={typed.tags} onChange={(e) => onType({ ...typed, tags: e.target.value })} />
    </>
  );
}

interface RowActions {
  readonly onEdit: (bookmark: BookmarkItem) => void;
  readonly onDelete: (bookmark: BookmarkItem) => void;
  readonly onChange: (edit: BookmarkEdit) => void;
  readonly onSave: (edit: BookmarkEdit) => void;
  readonly onCancel: (id: string) => void;
}

const BookmarkRow = memo(function BookmarkRow({ bookmark: b, edit, isBegun, isSaving, onEdit, onDelete, onChange, onSave, onCancel }: RowActions & {
  readonly bookmark: BookmarkItem;
  /** What is typed for it, while its form is open. */
  readonly edit: BookmarkEdit | undefined;
  readonly isBegun: boolean;
  readonly isSaving: boolean;
}) {
  return (
    <div data-row={b.id} style={{ paddingBottom: 4 }}>
      <div className="gv-row-between">
        <button type="button" className="gv-nav-item" style={{ minWidth: 0 }} title={b.url} onClick={() => void openExternalUrl(b.url)}>
          {/* However long the link is, it leaves the title its room */}
          <span className="gv-truncate" style={{ flex: 'none', maxWidth: '65%' }}>{b.title}</span>
          <span className="gv-muted gv-truncate" style={{ fontSize: 11 }}>{b.url}</span>
        </button>
        {!edit && (
          <button type="button" className="gv-icon-btn" title="Change bookmark" aria-label={`Change bookmark ${b.title}`} onClick={() => onEdit(b)}>
            <Pencil size={13} />
          </button>
        )}
        <button type="button" className="gv-icon-btn" title="Delete bookmark" aria-label={`Delete bookmark ${b.title}`} onClick={() => onDelete(b)}>
          <Trash2 size={13} />
        </button>
      </div>
      {edit ? (
        <div className="gv-dest-stack" data-kept role="group" aria-label={`Changes to ${b.title}`} style={{ gap: 8 }}>
          <BookmarkFields typed={edit.typed} isBegun={isBegun} onType={(typed) => onChange({ ...edit, typed })} />
          <div className="gv-row-wrap">
            <button type="button" className="gv-btn gv-btn-accent" disabled={isSaving || !isBookmarkTouched(edit) || !edit.typed.title.trim() || !edit.typed.url.trim()} onClick={() => onSave(edit)}>
              {isSaving ? 'Saving…' : 'Save Changes'}
            </button>
            <button type="button" className="gv-btn" onClick={() => onCancel(b.id)}>Cancel</button>
          </div>
        </div>
      ) : (
        <>
          {b.tags.length > 0 && (
            <div className="gv-row-wrap" role="group" aria-label={`Tags of ${b.title}`} style={{ gap: 4, padding: '0 10px' }}>
              {b.tags.map((tag) => <span key={tag} className="gv-pill" style={{ whiteSpace: 'normal', overflowWrap: 'anywhere' }}>{tag}</span>)}
            </div>
          )}
          {b.notes && (
            <div className="gv-muted" style={{ padding: '4px 10px 0', fontSize: 13, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
              <LongText id={`bookmark ${b.id}`} text={b.notes} chars={NOTE_CHARS} />
            </div>
          )}
        </>
      )}
    </div>
  );
});

// The rows are gone through only when one of them changes, not at every key pressed in a field beside them, and only the
// ones that did change are drawn again
export const BookmarkRows = memo(function BookmarkRows({ bookmarks, edits, begun, saving, ...actions }: RowActions & {
  readonly bookmarks: readonly BookmarkItem[];
  readonly edits: BookmarkEdits;
  /** The one whose form was opened with the last press. */
  readonly begun: string | undefined;
  readonly saving: string | undefined;
}) {
  return (
    <ListParts rows={bookmarks}>
      {(b) => {
        const kept = edits[b.id];
        return <BookmarkRow bookmark={b} edit={kept && !isBookmarkTouched(kept) ? editOfBookmark(b) : kept} isBegun={begun === b.id} isSaving={saving === b.id} {...actions} />;
      }}
    </ListParts>
  );
});
