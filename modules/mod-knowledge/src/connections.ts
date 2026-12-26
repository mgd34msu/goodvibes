/** What a knowledge entry is connected with: the entries it is linked to, and the other names it goes by. */
import type { Database } from 'bun:sqlite';
import type { KnowledgeEdge } from './index.ts';

/**
 * One spelling for how two entries belong together: "Depends on" as a person types it is `depends_on` as an agent writes it.
 * Up to 4.4.0 it was kept as it came, so it is brought to this wherever it is read as well.
 */
export function relationOf(words: string): string {
  return words.normalize('NFC').toLowerCase().replace(/[\s_\p{Pd}]+/gu, '_').replace(/^_|_$/g, '') || words;
}

/** Whether something has not come yet. Two links that say the same between the same entries are one. */
function firstOfItsKind(): (...parts: readonly string[]) => boolean {
  const seen = new Set<string>();
  return (...parts) => {
    const key = JSON.stringify(parts);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  };
}

export interface KnowledgeEdgeRow {
  readonly id: string;
  readonly from_id: string;
  readonly to_id: string;
  readonly relation: string;
  readonly created_at: number;
}

/** The links that are stored in these rows, each once. */
export function edgesOf(rows: readonly KnowledgeEdgeRow[]): KnowledgeEdge[] {
  const isFirst = firstOfItsKind();
  return rows
    .map((row) => ({ id: row.id, fromId: row.from_id, toId: row.to_id, relation: relationOf(row.relation), createdAt: row.created_at }))
    .filter(({ fromId, toId, relation }) => isFirst(fromId, toId, relation));
}

export interface KnowledgeLink {
  /** The entry at the other end. */
  readonly nodeId: string;
  readonly title: string;
  readonly relation: string;
  readonly direction: 'outgoing' | 'incoming';
}

export interface KnowledgeConnections {
  /** The newest first. */
  readonly links: readonly KnowledgeLink[];
  readonly aliases: readonly string[];
}

/** The connections of each of these entries. Entries at the other end count only where `isListed` holds for them, as SQL about `other`. */
export function connectionsOf(db: Database, ids: readonly string[], isListed = 'TRUE'): ReadonlyMap<string, KnowledgeConnections> {
  const wanted = JSON.stringify(ids);
  const found = new Map(ids.map((id) => [id, { links: [] as KnowledgeLink[], aliases: [] as string[] }]));
  const isFirst = firstOfItsKind();
  for (const link of db.query<KnowledgeLink & { readonly id: string }, [string]>(`
    SELECT edge.from_id AS id, other.id AS nodeId, other.title, edge.relation, 'outgoing' AS direction, edge.created_at AS at
    FROM mod_knowledge_edges edge JOIN mod_knowledge_nodes other ON other.id = edge.to_id
    WHERE edge.from_id IN (SELECT value FROM json_each(?1)) AND ${isListed}
    UNION ALL
    SELECT edge.to_id, other.id, other.title, edge.relation, 'incoming', edge.created_at
    FROM mod_knowledge_edges edge JOIN mod_knowledge_nodes other ON other.id = edge.from_id
    WHERE edge.to_id IN (SELECT value FROM json_each(?1)) AND ${isListed}
    ORDER BY at DESC
  `).all(wanted)) {
    const { nodeId, title, direction } = link;
    const relation = relationOf(link.relation);
    if (isFirst(link.id, nodeId, direction, relation)) found.get(link.id)?.links.push({ nodeId, title, relation, direction });
  }
  for (const alias of db.query<{ readonly id: string; readonly name: string }, [string]>(`
    SELECT canonical_node_id AS id, alias_display AS name FROM mod_knowledge_aliases
    WHERE canonical_node_id IN (SELECT value FROM json_each(?)) ORDER BY created_at, rowid
  `).all(wanted)) found.get(alias.id)?.aliases.push(alias.name);
  return found;
}
