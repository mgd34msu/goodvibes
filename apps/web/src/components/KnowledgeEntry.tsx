import { useState } from 'react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { useReadingByItself, useReadings, type WhyRead } from '../lib/use-readings.ts';
import { MarkdownMessage } from './MarkdownMessage.tsx';
import { LoadStatusLine } from './LoadStatusLine.tsx';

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

/**
 * A knowledge entry to its end: the text, its other names, the entries it is linked to, and where it comes from. Another
 * entry is another one of these, by its `key`.
 */
export function KnowledgeEntry({ client, isConnected, id, changes, onOpen }: {
  readonly client: GoodVibesClient | null;
  readonly isConnected: boolean;
  readonly id: string;
  /** Counts up whenever entries changed; what is shown is read again then. */
  readonly changes: number;
  readonly onOpen: (id: string) => void;
}) {
  const [entry, setEntry] = useState<WholeEntry | null>();
  const { readings, read } = useReadings(client);
  const load = (why: WhyRead): void => {
    void read<WholeEntry | null>('entry', 'knowledge.getNode', { id }, setEntry, why);
  };
  useReadingByItself(client, isConnected, changes, load);

  const line = <LoadStatusLine reading={readings['entry']} what="The text and the links of this entry" onLoad={() => load({ isByPerson: true })} />;
  if (entry === undefined) return line;
  if (entry === null) return <div className="gv-muted" role="status">This entry was deleted.</div>;
  const { node, links, aliases } = entry;
  return (
    <article className="gv-dest-stack" aria-label={node.title} style={{ overflowWrap: 'anywhere' }}>
      {line}
      <strong>{node.title}</strong>
      <div className="gv-markdown" style={{ fontSize: 13 }}><MarkdownMessage content={node.body} /></div>
      {aliases.length > 0 && <div className="gv-muted" style={{ fontSize: 12 }}>Also called {aliases.join(', ')}</div>}
      {links.length > 0 && (
        <div className="gv-long-list" style={{ maxHeight: 240 }}>
          {links.map((link, i) => (
            <button key={i} type="button" className="gv-nav-item" data-row={`${link.direction} ${link.relation} ${link.nodeId}`} onClick={() => onOpen(link.nodeId)}>
              <span>
                {link.direction === 'outgoing'
                  ? <><span className="gv-muted">{link.relation.replaceAll('_', ' ')}</span> {link.title}</>
                  : <>{link.title} <span className="gv-muted">{link.relation.replaceAll('_', ' ')} this</span></>}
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
