import { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import type { JudgmentPort } from '@goodvibes/judgment';
import { redactLocalText } from '@goodvibes/redaction';
import { contentRankBattery, scopeSelectionBattery } from './batteries.ts';

export interface KnowledgeNode {
  readonly id: string;
  readonly space: string;
  readonly slug: string;
  readonly title: string;
  readonly body: string;
  readonly sourceUri?: string | undefined;
  readonly revision: number;
  readonly updatedAt: number;
}

export interface KnowledgeEdge {
  readonly id: string;
  readonly fromId: string;
  readonly toId: string;
  readonly relation: string;
  readonly createdAt: number;
}

function toSlug(value: string): string {
  const ascii = value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (ascii.length > 0) return ascii;
  const hash = createHash('sha256').update(value.trim()).digest('hex').slice(0, 10);
  return `node-${hash}`;
}

export class KnowledgeGraphStore {
  constructor(private readonly db: Database) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mod_knowledge_nodes (
        id TEXT PRIMARY KEY,
        space TEXT NOT NULL,
        slug TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        source_uri TEXT,
        revision INTEGER NOT NULL DEFAULT 1,
        updated_at INTEGER NOT NULL,
        UNIQUE(space, slug)
      );
      CREATE TABLE IF NOT EXISTS mod_knowledge_edges (
        id TEXT PRIMARY KEY,
        from_id TEXT NOT NULL REFERENCES mod_knowledge_nodes(id) ON DELETE CASCADE,
        to_id TEXT NOT NULL REFERENCES mod_knowledge_nodes(id) ON DELETE CASCADE,
        relation TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_knowledge_edges_from ON mod_knowledge_edges(from_id);
      CREATE INDEX IF NOT EXISTS idx_knowledge_edges_to ON mod_knowledge_edges(to_id);
      CREATE VIRTUAL TABLE IF NOT EXISTS mod_knowledge_fts USING fts5(
        title,
        body,
        slug,
        content='mod_knowledge_nodes',
        content_rowid='rowid'
      );
      CREATE TRIGGER IF NOT EXISTS mod_knowledge_ai AFTER INSERT ON mod_knowledge_nodes BEGIN
        INSERT INTO mod_knowledge_fts(rowid, title, body, slug) VALUES (new.rowid, new.title, new.body, new.slug);
      END;
      CREATE TRIGGER IF NOT EXISTS mod_knowledge_ad AFTER DELETE ON mod_knowledge_nodes BEGIN
        INSERT INTO mod_knowledge_fts(mod_knowledge_fts, rowid, title, body, slug) VALUES ('delete', old.rowid, old.title, old.body, old.slug);
      END;
      CREATE TRIGGER IF NOT EXISTS mod_knowledge_au AFTER UPDATE ON mod_knowledge_nodes BEGIN
        INSERT INTO mod_knowledge_fts(mod_knowledge_fts, rowid, title, body, slug) VALUES ('delete', old.rowid, old.title, old.body, old.slug);
        INSERT INTO mod_knowledge_fts(rowid, title, body, slug) VALUES (new.rowid, new.title, new.body, new.slug);
      END;
    `);
    this.db.exec("INSERT INTO mod_knowledge_fts(mod_knowledge_fts) VALUES ('rebuild');");
  }

  upsertNode(input: {
    readonly space?: string | undefined;
    readonly slug?: string | undefined;
    readonly title: string;
    readonly body: string;
    readonly sourceUri?: string | undefined;
  }): KnowledgeNode {
    const space = input.space?.trim() || 'default';
    const title = redactLocalText(input.title.trim());
    const slug = toSlug(input.slug !== undefined ? redactLocalText(input.slug) : title);
    const body = redactLocalText(input.body);
    const safeSourceUri = input.sourceUri !== undefined ? redactLocalText(input.sourceUri.trim()) : undefined;
    const updatedAt = Date.now();
    const candidateId = `kn_${randomUUID().slice(0, 10)}`;

    const row = this.db.query<
      { id: string; revision: number },
      [string, string, string, string, string, string | null, number]
    >(`
      INSERT INTO mod_knowledge_nodes (id, space, slug, title, body, source_uri, revision, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 1, ?)
      ON CONFLICT(space, slug) DO UPDATE SET
        title = excluded.title,
        body = excluded.body,
        source_uri = excluded.source_uri,
        revision = mod_knowledge_nodes.revision + 1,
        updated_at = excluded.updated_at
      RETURNING id, revision
    `).get(candidateId, space, slug, title, body, safeSourceUri ?? null, updatedAt)!;

    return {
      id: row.id,
      space,
      slug,
      title,
      body,
      ...(safeSourceUri !== undefined ? { sourceUri: safeSourceUri } : {}),
      revision: row.revision,
      updatedAt,
    };
  }

  link(fromId: string, toId: string, relation: string): KnowledgeEdge {
    const fromExists = this.db.query<{ id: string }, [string]>('SELECT id FROM mod_knowledge_nodes WHERE id = ?').get(fromId);
    const toExists = this.db.query<{ id: string }, [string]>('SELECT id FROM mod_knowledge_nodes WHERE id = ?').get(toId);
    if (!fromExists || !toExists) {
      throw new Error(`Cannot link unknown knowledge node(s): ${fromId} -> ${toId}`);
    }
    const id = `ke_${randomUUID().slice(0, 10)}`;
    const createdAt = Date.now();
    const rel = relation.trim();
    this.db.query('INSERT INTO mod_knowledge_edges (id, from_id, to_id, relation, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, fromId, toId, rel, createdAt);
    return { id, fromId, toId, relation: rel, createdAt };
  }

  getGraph(opts?: { readonly space?: string | undefined; readonly query?: string | undefined; readonly limit?: number | undefined }): {
    readonly nodes: readonly KnowledgeNode[];
    readonly edges: readonly KnowledgeEdge[];
    readonly totalNodeCount: number;
    readonly totalEdgeCount: number;
  } {
    const limit = Math.max(1, Math.min(200, opts?.limit ?? 60));
    const totalNodeCount = (this.db.query<{ c: number }, [string | null, string | null]>(
      'SELECT COUNT(*) as c FROM mod_knowledge_nodes WHERE (? IS NULL OR space = ?)',
    ).get(opts?.space ?? null, opts?.space ?? null)?.c) ?? 0;
    const nodes = this.search(opts?.query ?? '', opts?.space, limit);
    const idSet = new Set(nodes.map((n) => n.id));
    const allEdges = this.db.query<
      { id: string; from_id: string; to_id: string; relation: string; created_at: number },
      []
    >('SELECT * FROM mod_knowledge_edges ORDER BY created_at DESC LIMIT 1000').all();
    const edges: KnowledgeEdge[] = [];
    for (const e of allEdges) {
      if (idSet.has(e.from_id) && idSet.has(e.to_id)) {
        edges.push({ id: e.id, fromId: e.from_id, toId: e.to_id, relation: e.relation, createdAt: e.created_at });
      }
    }
    const totalEdgeCount = (this.db.query<{ c: number }, []>('SELECT COUNT(*) as c FROM mod_knowledge_edges').get()?.c) ?? 0;
    return { nodes, edges, totalNodeCount, totalEdgeCount };
  }

  buildPacket(opts: {
    readonly task: string;
    readonly space?: string | undefined;
    readonly budgetTokens?: number | undefined;
  }): {
    readonly items: readonly { readonly id: string; readonly space: string; readonly slug: string; readonly title: string; readonly snippet: string; readonly estimatedTokens: number }[];
    readonly estimatedTokens: number;
    readonly truncated: boolean;
    readonly totalCandidates: number;
    readonly droppedCount: number;
  } {
    const budget = Math.max(128, Math.min(32_000, opts.budgetTokens ?? 2_000));
    const candidates = this.search(opts.task, opts.space, 80);
    const items: Array<{ readonly id: string; readonly space: string; readonly slug: string; readonly title: string; readonly snippet: string; readonly estimatedTokens: number }> = [];
    let usedTokens = 0;
    let droppedCount = 0;
    for (const node of candidates) {
      const snippet = node.body.slice(0, 1200);
      const est = Math.max(1, Math.ceil((node.title.length + snippet.length) / 4));
      if (usedTokens + est > budget) {
        droppedCount += 1;
        continue;
      }
      usedTokens += est;
      items.push({ id: node.id, space: node.space, slug: node.slug, title: node.title, snippet, estimatedTokens: est });
    }
    return {
      items,
      estimatedTokens: usedTokens,
      truncated: droppedCount > 0,
      totalCandidates: candidates.length,
      droppedCount,
    };
  }

  getNode(id: string): { node: KnowledgeNode; edges: KnowledgeEdge[] } | undefined {
    const r = this.db.query<
      { id: string; space: string; slug: string; title: string; body: string; source_uri: string | null; revision: number; updated_at: number },
      [string]
    >('SELECT * FROM mod_knowledge_nodes WHERE id = ?').get(id);
    if (!r) return undefined;
    const edges = this.db.query<
      { id: string; from_id: string; to_id: string; relation: string; created_at: number },
      [string, string]
    >('SELECT * FROM mod_knowledge_edges WHERE from_id = ? OR to_id = ?').all(id, id).map((e) => ({
      id: e.id,
      fromId: e.from_id,
      toId: e.to_id,
      relation: e.relation,
      createdAt: e.created_at,
    }));
    return {
      node: {
        id: r.id,
        space: r.space,
        slug: r.slug,
        title: r.title,
        body: r.body,
        ...(r.source_uri ? { sourceUri: r.source_uri } : {}),
        revision: r.revision,
        updatedAt: r.updated_at,
      },
      edges,
    };
  }

  search(query: string, space?: string, limit = 20): KnowledgeNode[] {
    const terms = query.trim().split(/\s+/).filter(Boolean);
    if (terms.length > 0) {
      const ftsExpr = terms.map((t) => `"${t.replace(/"/g, '""')}"*`).join(' OR ');
      try {
        const ftsRows = this.db.query<
          { id: string; space: string; slug: string; title: string; body: string; source_uri: string | null; revision: number; updated_at: number },
          [string, string | null, string | null, number]
        >(`
          SELECT k.*
          FROM mod_knowledge_fts f
          JOIN mod_knowledge_nodes k ON k.rowid = f.rowid
          WHERE mod_knowledge_fts MATCH ?
            AND (? IS NULL OR k.space = ?)
          ORDER BY bm25(mod_knowledge_fts), k.updated_at DESC
          LIMIT ?
        `).all(ftsExpr, space ?? null, space ?? null, limit);
        if (ftsRows.length > 0) {
          return ftsRows.map((r) => ({
            id: r.id,
            space: r.space,
            slug: r.slug,
            title: r.title,
            body: r.body,
            ...(r.source_uri ? { sourceUri: r.source_uri } : {}),
            revision: r.revision,
            updatedAt: r.updated_at,
          }));
        }
      } catch {
        // Fallback to substring scan
      }
    }

    const rows = space
      ? this.db.query<
          { id: string; space: string; slug: string; title: string; body: string; source_uri: string | null; revision: number; updated_at: number },
          [string]
        >('SELECT * FROM mod_knowledge_nodes WHERE space = ? ORDER BY updated_at DESC LIMIT 1000').all(space)
      : this.db.query<
          { id: string; space: string; slug: string; title: string; body: string; source_uri: string | null; revision: number; updated_at: number },
          []
        >('SELECT * FROM mod_knowledge_nodes ORDER BY updated_at DESC LIMIT 1000').all();
    const lowerTerms = terms.map((t) => t.toLowerCase());
    const nodes: KnowledgeNode[] = rows.map((r) => ({
      id: r.id,
      space: r.space,
      slug: r.slug,
      title: r.title,
      body: r.body,
      ...(r.source_uri ? { sourceUri: r.source_uri } : {}),
      revision: r.revision,
      updatedAt: r.updated_at,
    }));
    if (lowerTerms.length === 0) return nodes.slice(0, limit);
    return nodes
      .map((n) => ({
        n,
        score: lowerTerms.reduce((s, t) => s + (`${n.title} ${n.body} ${n.slug}`.toLowerCase().includes(t) ? 1 : 0), 0),
      }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || b.n.updatedAt - a.n.updatedAt)
      .slice(0, limit)
      .map((x) => x.n);
  }

  repointEdges(fromNodeId: string, toNodeId: string): void {
    const tx = this.db.transaction(() => {
      this.db.query('UPDATE mod_knowledge_edges SET from_id = ? WHERE from_id = ?').run(toNodeId, fromNodeId);
      this.db.query('UPDATE mod_knowledge_edges SET to_id = ? WHERE to_id = ?').run(toNodeId, fromNodeId);
      // Drop any self-loops created by consolidation
      this.db.query('DELETE FROM mod_knowledge_edges WHERE from_id = to_id').run();
    });
    tx();
  }

  deleteNode(id: string): boolean {
    const tx = this.db.transaction(() => {
      this.db.query('DELETE FROM mod_knowledge_edges WHERE from_id = ? OR to_id = ?').run(id, id);
      return this.db.query('DELETE FROM mod_knowledge_nodes WHERE id = ?').run(id).changes > 0;
    });
    return tx();
  }
}

export function createKnowledgeModule(
  db: Database,
  options?: { readonly judgmentPort?: (() => JudgmentPort | undefined) | undefined },
): GoodVibesModule {
  let store: KnowledgeGraphStore | null = null;
  const getStore = (): KnowledgeGraphStore => {
    if (!store) store = new KnowledgeGraphStore(db);
    return store;
  };
  return defineModule({
    manifest: {
      id: 'mod-knowledge',
      name: 'Knowledge Graph & Wiki',
      version: '4.0.0-alpha.1',
      kind: 'tool-pack',
      description: 'Versioned knowledge nodes, relations, citations, and passage search',
      capabilities: ['knowledge.upsertNode', 'knowledge.link', 'knowledge.search', 'knowledge.getNode', 'knowledge.deleteNode'],
    },
    setup(ctx) {
      getStore();
      ctx.registerRpc({
        method: 'knowledge.upsertNode',
        riskClass: 'write',
        description: 'Create or revise a knowledge graph node',
        inputSchema: z.object({
          space: z.string().trim().min(1).optional(),
          slug: z.string().trim().min(1).optional(),
          title: z.string().trim().min(1),
          body: z.string(),
          sourceUri: z.string().optional(),
        }),
        handler: async (p) => getStore().upsertNode(p),
      });
      ctx.registerRpc({
        method: 'knowledge.link',
        riskClass: 'write',
        description: 'Link two knowledge nodes with a typed relation',
        inputSchema: z.object({ fromId: z.string().min(1), toId: z.string().min(1), relation: z.string().trim().min(1) }),
        handler: async (p) => getStore().link(p.fromId, p.toId, p.relation),
      });
      ctx.registerRpc({
        method: 'knowledge.getNode',
        riskClass: 'read',
        description: 'Read a knowledge node and its graph edges',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => getStore().getNode(p.id) ?? null,
      });
      ctx.registerRpc({
        method: 'knowledge.graph',
        riskClass: 'read',
        description: 'Return knowledge graph nodes and edges for visual map rendering',
        inputSchema: z.object({
          space: z.string().optional(),
          query: z.string().optional(),
          limit: z.number().int().positive().max(200).optional(),
        }).optional(),
        handler: async (p) => getStore().getGraph(p),
      });
      ctx.registerRpc({
        method: 'knowledge.packet',
        riskClass: 'read',
        description: 'Pack budget-bounded knowledge snippets for a task with honest truncation metadata',
        inputSchema: z.object({
          task: z.string().trim().min(1),
          space: z.string().optional(),
          budgetTokens: z.number().int().min(128).max(32_000).optional(),
        }),
        handler: async (p) => getStore().buildPacket(p),
      });
      ctx.registerRpc({
        method: 'knowledge.search',
        riskClass: 'read',
        description: 'Search knowledge nodes across spaces',
        inputSchema: z.object({ query: z.string(), space: z.string().optional(), limit: z.number().int().positive().max(100).optional() }),
        handler: async (p) => ({ nodes: getStore().search(p.query, p.space, p.limit ?? 20) }),
      });
      ctx.registerRpc({
        method: 'knowledge.consolidate',
        riskClass: 'write',
        description: 'Deduplicate/consolidate duplicate titles within a knowledge space',
        inputSchema: z.object({ space: z.string().optional() }).optional(),
        handler: async (p) => {
          const all = getStore().search('', p?.space, 500);
          const byKey = new Map<string, KnowledgeNode>();
          let merged = 0;
          for (const n of all) {
            const key = `${n.space}::${n.title.trim().toLowerCase()}`;
            const prev = byKey.get(key);
            if (!prev) {
              byKey.set(key, n);
            } else {
              const combinedBody = prev.body.includes(n.body) ? prev.body : `${prev.body}\n\n---\n${n.body}`;
              const updated = getStore().upsertNode({ space: prev.space, slug: prev.slug, title: prev.title, body: combinedBody, sourceUri: prev.sourceUri });
              byKey.set(key, updated);
              getStore().repointEdges(n.id, updated.id);
              getStore().deleteNode(n.id);
              merged += 1;
            }
          }
          return { merged };
        },
      });
      ctx.registerRpc({
        method: 'knowledge.deleteNode',
        riskClass: 'write',
        description: 'Delete a knowledge node and its edges',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => ({ deleted: getStore().deleteNode(p.id) }),
      });
      ctx.registerRpc({
        method: 'knowledge.rank',
        riskClass: 'read',
        description: 'Select retrieval scope and rank candidate knowledge packets via System One batteries',
        inputSchema: z.object({
          query: z.string().trim().min(1),
          candidates: z.array(z.string().min(1)).max(16),
        }),
        handler: async (p) => {
          const port = options?.judgmentPort?.();
          if (!port) {
            return {
              evaluatedBy: 'classic',
              scope: 'both',
              ranked: p.candidates.map((text, index) => ({ index, text, relevance: 2 })),
            };
          }
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(new Error('Knowledge rank timed out')), 15_000);
          (timer as unknown as { unref?: () => void }).unref?.();
          try {
            const scopeRun = await scopeSelectionBattery.run(port, { prompt: redactLocalText(p.query) }, { site: 'mod-knowledge.rank', signal: controller.signal });
            const scored = await Promise.all(
              p.candidates.map(async (text, index) => {
                const run = await contentRankBattery.run(
                  port,
                  { query: redactLocalText(p.query), candidate: redactLocalText(text) },
                  { site: 'mod-knowledge.rank', signal: controller.signal },
                );
                return { index, text, relevance: run.readings.relevance.level };
              }),
            );
            scored.sort((a, b) => b.relevance - a.relevance);
            return { evaluatedBy: 'system-one', scope: scopeRun.readings.scope.choice, ranked: scored };
          } finally {
            clearTimeout(timer);
          }
        },
      });
      ctx.registerTool?.({
        name: 'knowledge_search',
        description: 'Search the workspace knowledge graph and wiki nodes.',
        riskClass: 'read',
        inputSchema: z.object({ query: z.string().min(1), space: z.string().optional(), limit: z.number().int().min(1).max(30).optional() }),
        activityLabel: (input) => `Searching knowledge: ${(input as { query?: string }).query ?? ''}`,
        execute: async (input) => {
          const p = input as { query: string; space?: string; limit?: number };
          const nodes = getStore().search(p.query, p.space, p.limit ?? 10);
          return {
            output: nodes.map((n) => `## ${n.title} (${n.space}/${n.slug})\n${n.body.slice(0, 400)}`).join('\n\n') || '(no knowledge nodes found)',
            detail: `${nodes.length} nodes`,
          };
        },
      });
      ctx.registerTool?.({
        name: 'knowledge_upsert',
        description: 'Create or update a versioned knowledge graph wiki node.',
        riskClass: 'write',
        inputSchema: z.object({ title: z.string().trim().min(1), body: z.string(), space: z.string().optional() }),
        activityLabel: (input) => `Updating knowledge: ${(input as { title?: string }).title ?? ''}`,
        execute: async (input) => {
          const node = getStore().upsertNode(input as { title: string; body: string; space?: string });
          return { output: `Saved knowledge node ${node.id} (${node.space}/${node.slug} rev ${node.revision})`, detail: node.slug };
        },
      });
    },
  });
}

export * from './batteries.ts';
