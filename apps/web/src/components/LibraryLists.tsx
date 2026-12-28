import { memo } from 'react';
import { Trash2 } from 'lucide-react';
import { openExternalUrl } from '../lib/desktop-actions.ts';
import { ListParts } from './ListParts.tsx';

export interface KnowledgeNode { readonly id: string; readonly title: string; readonly body: string; readonly revision: number }
export interface BookmarkItem { readonly id: string; readonly title: string; readonly url: string; readonly tags: readonly string[] }

export interface MemoryItem { readonly id: string; readonly scope: string; readonly title: string; readonly content: string; readonly tags: readonly string[] }

/** How much of an entry's text its row shows. The service ends a cut text with "…". */
export const NODE_PREVIEW_CHARS = 220;

// The rows are gone through only when one of them changes, not at every key pressed in a field beside them, and only the
// ones that did change are drawn again

const MemoryRow = memo(function MemoryRow({ memory: m, onDelete }: {
  readonly memory: MemoryItem;
  readonly onDelete: (memory: MemoryItem) => void;
}) {
  return (
    <div className="gv-card" data-row={m.id}>
      <div className="gv-row-between">
        <strong>{m.title}</strong>
        <button type="button" className="gv-icon-btn" aria-label={`Delete memory ${m.title}`} onClick={() => onDelete(m)}>
          <Trash2 size={13} />
        </button>
      </div>
      <div className="gv-muted" style={{ fontSize: 13 }}>{m.content}</div>
    </div>
  );
});

/** What lies in the folders for skills and is not used. */
export interface LeftOutSkill { readonly path: string; readonly why: string }

export function LeftOutSkills({ entries }: { readonly entries: readonly LeftOutSkill[] }) {
  if (entries.length === 0) return null;
  return (
    <div>
      <strong>Not used ({entries.length})</strong>
      {entries.map(({ path, why }) => (
        <div key={path} style={{ marginTop: 8, overflowWrap: 'anywhere' }}>
          <code style={{ fontSize: 11 }}>{path}</code>
          <div className="gv-muted" style={{ fontSize: 12 }}>{why}</div>
        </div>
      ))}
    </div>
  );
}

export const MemoryRows = memo(function MemoryRows({ memories, onDelete }: {
  readonly memories: readonly MemoryItem[];
  readonly onDelete: (memory: MemoryItem) => void;
}) {
  return <ListParts rows={memories}>{(m) => <MemoryRow memory={m} onDelete={onDelete} />}</ListParts>;
});

const KnowledgeNodeRow = memo(function KnowledgeNodeRow({ node: n, onOpen, onDelete }: {
  readonly node: KnowledgeNode;
  readonly onOpen: (id: string) => void;
  readonly onDelete: (node: KnowledgeNode) => void;
}) {
  return (
    <div className="gv-card" data-row={n.id}>
      <div className="gv-row-between">
        <strong style={{ minWidth: 0 }}>{n.title}</strong>
        <div className="gv-row">
          <button type="button" className="gv-btn" aria-label={`Read ${n.title}`} onClick={() => onOpen(n.id)}>Read</button>
          <button type="button" className="gv-icon-btn" title="Delete entry" aria-label={`Delete ${n.title}`} onClick={() => onDelete(n)}>
            <Trash2 size={13} />
          </button>
        </div>
      </div>
      <div className="gv-muted" style={{ fontSize: 13 }}>{n.body}</div>
    </div>
  );
});

export const KnowledgeNodeRows = memo(function KnowledgeNodeRows({ nodes, onOpen, onDelete }: {
  readonly nodes: readonly KnowledgeNode[];
  readonly onOpen: (id: string) => void;
  readonly onDelete: (node: KnowledgeNode) => void;
}) {
  return <ListParts rows={nodes}>{(n) => <KnowledgeNodeRow node={n} onOpen={onOpen} onDelete={onDelete} />}</ListParts>;
});

const KnowledgeNodeOption = memo(function KnowledgeNodeOption({ id, title }: { readonly id: string; readonly title: string }) {
  return <option value={id}>{title}</option>;
});

export const KnowledgeNodeOptions = memo(function KnowledgeNodeOptions({ titles }: {
  readonly titles: ReadonlyArray<{ readonly id: string; readonly title: string }>;
}) {
  return titles.map((n) => <KnowledgeNodeOption key={n.id} id={n.id} title={n.title} />);
});

const BookmarkRow = memo(function BookmarkRow({ bookmark: b, onDelete }: {
  readonly bookmark: BookmarkItem;
  readonly onDelete: (bookmark: BookmarkItem) => void;
}) {
  return (
    <div className="gv-row-between" data-row={b.id}>
      <button type="button" className="gv-nav-item" style={{ minWidth: 0 }} title={b.url} onClick={() => void openExternalUrl(b.url)}>
        {/* However long the link is, it leaves the title its room */}
        <span className="gv-truncate" style={{ flex: 'none', maxWidth: '65%' }}>{b.title}</span>
        <span className="gv-muted gv-truncate" style={{ fontSize: 11 }}>{b.url}</span>
      </button>
      <button type="button" className="gv-icon-btn" title="Delete bookmark" aria-label={`Delete bookmark ${b.title}`} onClick={() => onDelete(b)}>
        <Trash2 size={13} />
      </button>
    </div>
  );
});

export const BookmarkRows = memo(function BookmarkRows({ bookmarks, onDelete }: {
  readonly bookmarks: readonly BookmarkItem[];
  readonly onDelete: (bookmark: BookmarkItem) => void;
}) {
  return <ListParts rows={bookmarks}>{(b) => <BookmarkRow bookmark={b} onDelete={onDelete} />}</ListParts>;
});
