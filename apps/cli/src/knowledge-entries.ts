import { readWholeList } from '@goodvibes/client-runtime';

interface KnowledgeEntry {
  readonly id: string;
  readonly title: string;
  readonly revision: number;
}

/** Every knowledge entry. With a query, the best matches and then all others that hold its words. */
export async function readKnowledge(
  call: <T>(method: string, params: Record<string, unknown>) => Promise<T>,
  query: string,
  bodyChars?: number,
): Promise<{ readonly nodes: KnowledgeEntry[]; readonly hits: ReadonlyArray<{ readonly node: KnowledgeEntry }> }> {
  const { hits } = query
    ? await call<{ hits: Array<{ node: KnowledgeEntry }> }>('knowledge.search', { query, limit: 100 })
    : { hits: [] };
  const withWords = await readWholeList(async (offset) => {
    const page = await call<{ nodes: KnowledgeEntry[]; total: number }>('knowledge.list', {
      ...(query ? { query } : {}),
      limit: 500,
      offset,
      ...(bodyChars === undefined ? {} : { bodyChars }),
    });
    return { items: page.nodes, total: page.total };
  });
  const nodes = new Map([...hits.map(({ node }) => node), ...withWords].map((node) => [node.id, node]));
  return { nodes: [...nodes.values()], hits };
}
