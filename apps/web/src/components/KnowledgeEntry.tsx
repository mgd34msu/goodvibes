import { useEffect, useState } from 'react';
import { whyNotLoaded, type GoodVibesClient } from '@goodvibes/client-runtime';
import { MarkdownMessage } from './MarkdownMessage.tsx';

interface WholeEntry {
  readonly node: {
    readonly id: string;
    readonly title: string;
    readonly body: string;
    readonly revision: number;
    readonly updatedAt: number;
    readonly writtenBy?: string | undefined;
    readonly sourceUri?: string | undefined;
  };
  readonly links: ReadonlyArray<{
    readonly nodeId: string;
    readonly title: string;
    readonly relation: string;
    readonly direction: 'outgoing' | 'incoming';
  }>;
  readonly aliases: readonly string[];
}

/** A knowledge entry to its end: the text, its other names, the entries it is linked to, and where it comes from. */
export function KnowledgeEntry({ client, isConnected, id, changes, onOpen }: {
  readonly client: GoodVibesClient | null;
  readonly isConnected: boolean;
  readonly id: string;
  /** Counts up whenever entries changed; what is shown is read again then. */
  readonly changes: number;
  readonly onOpen: (id: string) => void;
}) {
  const [shown, setShown] = useState<{ readonly entry?: WholeEntry | null | undefined; readonly error?: string | undefined }>({});

  useEffect(() => {
    if (!client || !isConnected) return undefined;
    let isWanted = true;
    client.call<WholeEntry | null>('knowledge.getNode', { id }).then(
      (entry) => { if (isWanted) setShown({ entry }); },
      (err: unknown) => { if (isWanted) setShown({ error: whyNotLoaded(err) }); },
    );
    return () => { isWanted = false; };
  }, [client, isConnected, id, changes]);

  const { entry, error } = shown;
  if (error !== undefined) return <div className="gv-banner-warn" role="alert">This entry could not be loaded: {error}</div>;
  if (entry === null) return <div className="gv-muted" role="status">This entry was deleted.</div>;
  if (entry?.node.id !== id) return <div className="gv-muted" role="status">Loading…</div>;
  const { node, links, aliases } = entry;
  return (
    <article className="gv-dest-stack" aria-label={node.title} style={{ overflowWrap: 'anywhere' }}>
      <strong>{node.title}</strong>
      <div className="gv-markdown" style={{ fontSize: 13 }}><MarkdownMessage content={node.body} /></div>
      {aliases.length > 0 && <div className="gv-muted" style={{ fontSize: 12 }}>Also called {aliases.join(', ')}</div>}
      {links.length > 0 && (
        <div className="gv-long-list" style={{ maxHeight: 240 }}>
          {links.map((link, i) => (
            <button key={i} type="button" className="gv-nav-item" onClick={() => onOpen(link.nodeId)}>
              <span>
                {link.direction === 'outgoing'
                  ? <><span className="gv-muted">{link.relation}</span> {link.title}</>
                  : <>{link.title} <span className="gv-muted">{link.relation} this</span></>}
              </span>
            </button>
          ))}
        </div>
      )}
      <div className="gv-muted" style={{ fontSize: 12 }}>
        {node.revision > 1 ? `Version ${node.revision}, changed` : 'Saved'} {new Date(node.updatedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}
        {node.writtenBy && node.writtenBy !== 'owner' ? ` by ${node.writtenBy}` : ''}
        {node.sourceUri ? ` · from ${node.sourceUri}` : ''}
      </div>
    </article>
  );
}
