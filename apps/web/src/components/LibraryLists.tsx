import { memo } from 'react';
import { Trash2 } from 'lucide-react';
import { openExternalUrl } from '../lib/desktop-actions.ts';

export interface KnowledgeNode { readonly id: string; readonly title: string; readonly body: string; readonly revision: number }
export interface BookmarkItem { readonly id: string; readonly title: string; readonly url: string; readonly tags: readonly string[] }

export interface MemoryItem { readonly id: string; readonly scope: string; readonly title: string; readonly content: string; readonly tags: readonly string[] }

/** How much of an entry's text its row shows. The service ends a cut text with "…". */
export const NODE_PREVIEW_CHARS = 220;

// All of these are drawn again only when their rows change, not at every key pressed in a field beside them

export const MemoryRows = memo(function MemoryRows(props: {
  readonly memories: readonly MemoryItem[];
  readonly onDelete: (memory: MemoryItem) => void;
}) {
  return props.memories.map((m) => (
    <div key={m.id} className="gv-card">
      <div className="gv-row-between">
        <strong>{m.title}</strong>
        <button
          type="button"
          className="gv-icon-btn"
          aria-label={`Delete memory ${m.title}`}
          onClick={() => props.onDelete(m)}
        >
          <Trash2 size={13} />
        </button>
      </div>
      <div className="gv-muted" style={{ fontSize: 13 }}>{m.content}</div>
    </div>
  ));
});

export const KnowledgeNodeRows = memo(function KnowledgeNodeRows(props: {
  readonly nodes: readonly KnowledgeNode[];
  readonly onOpen: (id: string) => void;
  readonly onDelete: (node: KnowledgeNode) => void;
}) {
  return props.nodes.map((n) => (
    <div key={n.id} className="gv-card" data-row={n.id}>
      <div className="gv-row-between">
        <strong style={{ minWidth: 0 }}>{n.title}</strong>
        <div className="gv-row">
          <button type="button" className="gv-btn" aria-label={`Read ${n.title}`} onClick={() => props.onOpen(n.id)}>Read</button>
          <button
            type="button"
            className="gv-icon-btn"
            title="Delete entry"
            aria-label={`Delete ${n.title}`}
            onClick={() => props.onDelete(n)}
          >
            <Trash2 size={13} />
          </button>
        </div>
      </div>
      <div className="gv-muted" style={{ fontSize: 13 }}>{n.body}</div>
    </div>
  ));
});

export const KnowledgeNodeOptions = memo(function KnowledgeNodeOptions(props: {
  readonly titles: ReadonlyArray<{ readonly id: string; readonly title: string }>;
}) {
  return props.titles.map((n) => <option key={n.id} value={n.id}>{n.title}</option>);
});

export const BookmarkRows = memo(function BookmarkRows(props: {
  readonly bookmarks: readonly BookmarkItem[];
  readonly onDelete: (bookmark: BookmarkItem) => void;
}) {
  return props.bookmarks.map((b) => (
    <div key={b.id} className="gv-row-between">
      <button type="button" className="gv-nav-item" style={{ minWidth: 0 }} title={b.url} onClick={() => void openExternalUrl(b.url)}>
        <span className="gv-truncate">{b.title}</span>
        <span className="gv-muted gv-truncate" style={{ fontSize: 11 }}>{b.url}</span>
      </button>
      <button
        type="button"
        className="gv-icon-btn"
        title="Delete bookmark"
        aria-label={`Delete bookmark ${b.title}`}
        onClick={() => props.onDelete(b)}
      >
        <Trash2 size={13} />
      </button>
    </div>
  ));
});
