import { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import type { JudgmentPort } from '@goodvibes/judgment';
import { redactLocalText } from '@goodvibes/redaction';
import {
  CODE_VECTOR_DIMS,
  HASHED_EMBEDDING_PROVIDER,
  distanceToSimilarity,
  embeddingSpaceKey,
  encodeEmbeddingBlob,
  loadSqliteVecOrFallback,
  topKCosineSearch,
  type EmbeddingProvider,
  type VectorBackend,
} from '@goodvibes/tools-core';
import {
  contentRankBattery,
  entityAliasBattery,
  scopeSelectionBattery,
} from './batteries.ts';
import {
  discoverBrowserProfiles,
  readBrowserProfileEntries,
  type BrowserHistoryEntry,
  type DiscoveredBrowserProfile,
} from './browser-history.ts';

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

export interface KnowledgeAlias {
  readonly aliasNorm: string;
  readonly space: string;
  readonly canonicalNodeId: string;
  readonly aliasDisplay: string;
  readonly confidence: number;
  readonly createdAt: number;
}

export interface WorkPlanTaskRow {
  readonly spaceId: string;
  readonly workPlanId: string;
  readonly taskId: string;
  readonly recordId: string;
  readonly revision: number;
  readonly updatedAt: number;
  readonly status?: string | undefined;
  readonly sortOrder?: number | undefined;
  readonly task?: Record<string, unknown> | undefined;
}

function toSlug(value: string): string {
  const ascii = value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (ascii.length > 0) return ascii;
  const hash = createHash('sha256').update(value.trim()).digest('hex').slice(0, 10);
  return `node-${hash}`;
}

function normalizeAlias(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();
}

const FINISHED_TASK_STATUSES = new Set(['done', 'completed', 'cancelled', 'canceled', 'archived']);
const WORK_PLAN_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const WORK_PLAN_MAX_FINISHED = 200;

export class KnowledgeGraphStore {
  private readonly backend: VectorBackend;
  private vec0Available = false;
  private provider: EmbeddingProvider;

  constructor(
    private readonly db: Database,
    options?: { readonly embeddingProvider?: EmbeddingProvider | undefined },
  ) {
    this.provider = options?.embeddingProvider ?? HASHED_EMBEDDING_PROVIDER;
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
      CREATE TABLE IF NOT EXISTS mod_knowledge_vectors (
        node_id TEXT PRIMARY KEY REFERENCES mod_knowledge_nodes(id) ON DELETE CASCADE,
        embedding BLOB NOT NULL,
        space_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mod_knowledge_aliases (
        alias_norm TEXT NOT NULL,
        space TEXT NOT NULL,
        canonical_node_id TEXT NOT NULL REFERENCES mod_knowledge_nodes(id) ON DELETE CASCADE,
        alias_display TEXT NOT NULL,
        confidence REAL NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (space, alias_norm)
      );
      CREATE TABLE IF NOT EXISTS mod_knowledge_work_plan_tasks (
        space_id TEXT NOT NULL,
        work_plan_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        record_id TEXT NOT NULL UNIQUE,
        revision INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        status TEXT,
        sort_order REAL,
        task_json TEXT,
        PRIMARY KEY (space_id, work_plan_id, task_id)
      );
      CREATE INDEX IF NOT EXISTS idx_knowledge_edges_from ON mod_knowledge_edges(from_id);
      CREATE INDEX IF NOT EXISTS idx_knowledge_edges_to ON mod_knowledge_edges(to_id);
      CREATE INDEX IF NOT EXISTS idx_knowledge_wp_rev ON mod_knowledge_work_plan_tasks(space_id, work_plan_id, revision);
      CREATE TABLE IF NOT EXISTS mod_knowledge_work_plan_meta (
        space_id TEXT NOT NULL,
        work_plan_id TEXT NOT NULL,
        last_revision INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (space_id, work_plan_id)
      );
      CREATE TABLE IF NOT EXISTS mod_knowledge_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_knowledge_wp_sort ON mod_knowledge_work_plan_tasks(space_id, work_plan_id, sort_order);
      CREATE INDEX IF NOT EXISTS idx_knowledge_wp_status ON mod_knowledge_work_plan_tasks(space_id, work_plan_id, status, updated_at);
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
    this.backend = loadSqliteVecOrFallback(this.db);
    if (this.backend === 'sqlite-vec') {
      try {
        this.db.exec(
          `CREATE VIRTUAL TABLE IF NOT EXISTS mod_knowledge_vec0 USING vec0(node_id TEXT PRIMARY KEY, embedding float[${CODE_VECTOR_DIMS}])`,
        );
        this.vec0Available = true;
      } catch {
        this.vec0Available = false;
      }
    }
    this.reconcileVectorSpace(embeddingSpaceKey(this.provider));
  }

  private getMeta(key: string): string | undefined {
    const row = this.db.query<{ value: string }, [string]>('SELECT value FROM mod_knowledge_meta WHERE key = ?').get(key);
    return row?.value;
  }

  private setMeta(key: string, value: string): void {
    this.db.query(
      'INSERT INTO mod_knowledge_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    ).run(key, value);
  }

  private reconcileVectorSpace(activeSpace: string): void {
    const prevSpace = this.getMeta('embedding_space');
    const hasForeignVecs = Boolean(
      this.db.query<{ x: number }, [string]>(
        'SELECT 1 AS x FROM mod_knowledge_vectors WHERE space_id != ? LIMIT 1',
      ).get(activeSpace),
    );
    if ((prevSpace !== undefined && prevSpace !== activeSpace) || hasForeignVecs) {
      this.db.query('DELETE FROM mod_knowledge_vectors WHERE space_id != ?').run(activeSpace);
      if (this.vec0Available) {
        try {
          this.db.exec('DELETE FROM mod_knowledge_vec0');
          const activeRows = this.db.query<{ node_id: string; embedding: Uint8Array }, [string]>(
            'SELECT node_id, embedding FROM mod_knowledge_vectors WHERE space_id = ?',
          ).all(activeSpace);
          for (const row of activeRows) {
            try {
              this.db.query('INSERT INTO mod_knowledge_vec0 (node_id, embedding) VALUES (?, ?)').run(row.node_id, row.embedding);
            } catch { /* ignore incompatible dim */ }
          }
        } catch { /* ignore */ }
      }
    }
    this.setMeta('embedding_space', activeSpace);
  }

  setEmbeddingProvider(provider: EmbeddingProvider): void {
    const nextSpace = embeddingSpaceKey(provider);
    this.provider = provider;
    this.reconcileVectorSpace(nextSpace);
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

    const node: KnowledgeNode = {
      id: row.id,
      space,
      slug,
      title,
      body,
      ...(safeSourceUri !== undefined ? { sourceUri: safeSourceUri } : {}),
      revision: row.revision,
      updatedAt,
    };
    return node;
  }

  async indexNodes(nodes: readonly KnowledgeNode[]): Promise<number> {
    if (nodes.length === 0) return 0;
    const spaceId = embeddingSpaceKey(this.provider);
    const texts = nodes.map((n) => `${n.title}\n${n.slug}\n${n.body.slice(0, 2000)}`);
    const vectors = await this.provider.embedBatch(texts);
    const now = Date.now();
    const tx = this.db.transaction(() => {
      for (let i = 0; i < nodes.length; i += 1) {
        const node = nodes[i]!;
        const vec = vectors[i];
        if (!vec) continue;
        const blob = encodeEmbeddingBlob(vec, CODE_VECTOR_DIMS);
        this.db.query(`
          INSERT INTO mod_knowledge_vectors (node_id, embedding, space_id, revision, updated_at)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(node_id) DO UPDATE SET
            embedding = excluded.embedding,
            space_id = excluded.space_id,
            revision = excluded.revision,
            updated_at = excluded.updated_at
        `).run(node.id, blob, spaceId, node.revision, now);
        if (this.vec0Available) {
          try {
            this.db.query('DELETE FROM mod_knowledge_vec0 WHERE node_id = ?').run(node.id);
            this.db.query('INSERT INTO mod_knowledge_vec0 (node_id, embedding) VALUES (?, ?)').run(node.id, blob);
          } catch { /* ignore */ }
        }
      }
    });
    tx();
    return nodes.length;
  }

  async reindexStale(limit = 500): Promise<number> {
    const spaceId = embeddingSpaceKey(this.provider);
    const rows = this.db.query<
      { id: string; space: string; slug: string; title: string; body: string; source_uri: string | null; revision: number; updated_at: number },
      [string, number]
    >(`
      SELECT k.*
      FROM mod_knowledge_nodes k
      LEFT JOIN mod_knowledge_vectors v ON v.node_id = k.id
      WHERE v.node_id IS NULL OR v.space_id != ? OR v.revision != k.revision
      ORDER BY k.updated_at DESC
      LIMIT ?
    `).all(spaceId, limit);
    return this.indexNodes(
      rows.map((r) => ({
        id: r.id,
        space: r.space,
        slug: r.slug,
        title: r.title,
        body: r.body,
        ...(r.source_uri ? { sourceUri: r.source_uri } : {}),
        revision: r.revision,
        updatedAt: r.updated_at,
      })),
    );
  }

  vectorStats(): {
    readonly backend: VectorBackend;
    readonly dims: number;
    readonly spaceId: string;
    readonly semanticRetrievalAvailable: boolean;
    readonly totalNodes: number;
    readonly indexedCount: number;
    readonly awaitingReembed: number;
  } {
    const spaceId = embeddingSpaceKey(this.provider);
    const total = this.db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM mod_knowledge_nodes').get()?.c ?? 0;
    const indexed = this.db.query<{ c: number }, [string]>(
      'SELECT COUNT(*) AS c FROM mod_knowledge_vectors v JOIN mod_knowledge_nodes k ON k.id = v.node_id WHERE v.space_id = ? AND v.revision = k.revision',
    ).get(spaceId)?.c ?? 0;
    return {
      backend: this.vec0Available ? 'sqlite-vec' : 'pure-ts-cosine',
      dims: CODE_VECTOR_DIMS,
      spaceId,
      semanticRetrievalAvailable: this.provider.semanticRetrievalAvailable,
      totalNodes: total,
      indexedCount: indexed,
      awaitingReembed: Math.max(0, total - indexed),
    };
  }

  async hybridSearch(
    query: string,
    opts?: { readonly space?: string | undefined; readonly limit?: number | undefined },
  ): Promise<Array<{ readonly node: KnowledgeNode; readonly score: number; readonly vectorSimilarity?: number | undefined }>> {
    const limit = Math.max(1, Math.min(100, opts?.limit ?? 20));
    const trimmed = query.trim();
    if (trimmed) await this.reindexStale(250);

    const lexNodes = this.search(trimmed, opts?.space, limit * 2);
    const lexScores = new Map<string, number>();
    lexNodes.forEach((n, idx) => lexScores.set(n.id, 1 / (1 + idx)));

    const vecScores = new Map<string, number>();
    if (trimmed) {
      const [qVec] = await this.provider.embedBatch([trimmed]);
      if (qVec) {
        const spaceId = embeddingSpaceKey(this.provider);
        const rows = this.db.query<
          { node_id: string; embedding: Uint8Array },
          [string, string | null, string | null]
        >(`
          SELECT v.node_id, v.embedding
          FROM mod_knowledge_vectors v
          JOIN mod_knowledge_nodes k ON k.id = v.node_id
          WHERE v.space_id = ? AND (? IS NULL OR k.space = ?)
        `).all(spaceId, opts?.space ?? null, opts?.space ?? null);

        if (this.vec0Available && !opts?.space) {
          try {
            const qBlob = encodeEmbeddingBlob(qVec, CODE_VECTOR_DIMS);
            const knn = this.db.query<{ node_id: string; distance: number }, [Uint8Array, number]>(
              'SELECT node_id, distance FROM mod_knowledge_vec0 WHERE embedding MATCH ? AND k = ?',
            ).all(qBlob, limit * 2);
            for (const row of knn) vecScores.set(row.node_id, distanceToSimilarity(row.distance));
          } catch { /* fall back */ }
        }
        if (vecScores.size === 0 && rows.length > 0) {
          const entries = rows.map((r, idx) => ({ rowid: idx, embedding: r.embedding }));
          for (const hit of topKCosineSearch(qVec, entries, limit * 2)) {
            const nid = rows[hit.rowid]?.node_id;
            if (nid && hit.similarity > 0.05) vecScores.set(nid, hit.similarity);
          }
        }
      }
    }

    const ids = new Set<string>([...lexScores.keys(), ...vecScores.keys()]);
    const out: Array<{ readonly node: KnowledgeNode; readonly score: number; readonly vectorSimilarity?: number | undefined }> = [];
    for (const id of ids) {
      const found = this.getNode(id)?.node;
      if (!found) continue;
      const lex = lexScores.get(id) ?? 0;
      const vec = vecScores.get(id) ?? 0;
      out.push({
        node: found,
        score: lex * 0.55 + vec * 0.45,
        ...(vec > 0 ? { vectorSimilarity: vec } : {}),
      });
    }
    return out.sort((a, b) => b.score - a.score || b.node.updatedAt - a.node.updatedAt).slice(0, limit);
  }

  // -------------------------------------------------------------------------
  // Entity Alias Resolution
  // -------------------------------------------------------------------------

  addAlias(input: {
    readonly space?: string | undefined;
    readonly alias: string;
    readonly canonicalNodeId: string;
    readonly confidence?: number | undefined;
  }): KnowledgeAlias {
    const space = input.space?.trim() || 'default';
    const node = this.getNode(input.canonicalNodeId)?.node;
    if (!node) throw new Error(`Canonical knowledge node not found: ${input.canonicalNodeId}`);
    const aliasDisplay = redactLocalText(input.alias.trim());
    const aliasNorm = normalizeAlias(aliasDisplay);
    if (!aliasNorm) throw new Error('Alias cannot be empty');
    const confidence = Math.max(0, Math.min(1, input.confidence ?? 1));
    const createdAt = Date.now();
    this.db.query(`
      INSERT INTO mod_knowledge_aliases (alias_norm, space, canonical_node_id, alias_display, confidence, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(space, alias_norm) DO UPDATE SET
        canonical_node_id = excluded.canonical_node_id,
        alias_display = excluded.alias_display,
        confidence = excluded.confidence,
        created_at = excluded.created_at
    `).run(aliasNorm, space, node.id, aliasDisplay, confidence, createdAt);
    return { aliasNorm, space, canonicalNodeId: node.id, aliasDisplay, confidence, createdAt };
  }

  listAliases(space?: string): KnowledgeAlias[] {
    const rows = space
      ? this.db.query<
          { alias_norm: string; space: string; canonical_node_id: string; alias_display: string; confidence: number; created_at: number },
          [string]
        >('SELECT * FROM mod_knowledge_aliases WHERE space = ? ORDER BY created_at DESC').all(space)
      : this.db.query<
          { alias_norm: string; space: string; canonical_node_id: string; alias_display: string; confidence: number; created_at: number },
          []
        >('SELECT * FROM mod_knowledge_aliases ORDER BY created_at DESC').all();
    return rows.map((r) => ({
      aliasNorm: r.alias_norm,
      space: r.space,
      canonicalNodeId: r.canonical_node_id,
      aliasDisplay: r.alias_display,
      confidence: r.confidence,
      createdAt: r.created_at,
    }));
  }

  async resolveAlias(input: {
    readonly name: string;
    readonly context?: string | undefined;
    readonly space?: string | undefined;
    readonly judgmentPort?: JudgmentPort | undefined;
  }): Promise<{
    readonly resolved: boolean;
    readonly via: 'alias-table' | 'exact-title' | 'system-one' | 'none';
    readonly node?: KnowledgeNode | undefined;
    readonly confidence: number;
  }> {
    const space = input.space?.trim() || 'default';
    const norm = normalizeAlias(input.name);
    if (!norm) return { resolved: false, via: 'none', confidence: 0 };

    // 1. Direct alias table lookup
    const aliasRow = this.db.query<{ canonical_node_id: string; confidence: number }, [string, string]>(
      'SELECT canonical_node_id, confidence FROM mod_knowledge_aliases WHERE space = ? AND alias_norm = ?',
    ).get(space, norm);
    if (aliasRow) {
      const node = this.getNode(aliasRow.canonical_node_id)?.node;
      if (node) return { resolved: true, via: 'alias-table', node, confidence: aliasRow.confidence };
    }

    // 2. Exact normalized title/slug match
    const candidates = this.search(input.name, space, 12);
    for (const c of candidates) {
      if (normalizeAlias(c.title) === norm || normalizeAlias(c.slug) === norm) {
        return { resolved: true, via: 'exact-title', node: c, confidence: 1 };
      }
    }

    // 3. System One `entityAliasBattery` resolution against top shortlist
    if (input.judgmentPort) {
      const pool = candidates.length > 0 ? candidates : this.search('', space, 12);
      for (const c of pool.slice(0, 6)) {
        try {
          const run = await entityAliasBattery.run(
            input.judgmentPort,
            {
              entityA: { name: redactLocalText(input.name), context: redactLocalText(input.context ?? '') },
              entityB: { name: c.title, context: c.body.slice(0, 260) },
            },
            { site: 'mod-knowledge.entity-alias' },
          );
          if (run.readings.same_entity.outcome === 'act' && run.readings.same_entity.verdict === 'yes') {
            this.addAlias({ space, alias: input.name, canonicalNodeId: c.id, confidence: run.readings.same_entity.probability });
            return { resolved: true, via: 'system-one', node: c, confidence: run.readings.same_entity.probability };
          }
        } catch {
          // Continue to next candidate
        }
      }
    }

    return { resolved: false, via: 'none', confidence: 0 };
  }

  // -------------------------------------------------------------------------
  // Browser History & Bookmarks Ingestion
  // -------------------------------------------------------------------------

  ingestBrowserEntries(
    entries: readonly BrowserHistoryEntry[],
    space = 'browser-history',
  ): { readonly ingestedDomains: number; readonly ingestedEntries: number; readonly nodeIds: readonly string[]; readonly space: string } {
    // Pin all browser-history ingestion strictly inside an untrusted `browser-history` namespace
    // so external webpage titles/URLs can never enter owner-trusted `default`/`global`/`project:*` spaces.
    const trimmedSpace = space.trim().toLowerCase();
    const safeSpace = trimmedSpace === '' || trimmedSpace === 'browser-history'
      ? 'browser-history'
      : trimmedSpace.startsWith('browser-history:')
        ? trimmedSpace
        : `browser-history:${toSlug(trimmedSpace)}`;
    const byDomain = new Map<string, BrowserHistoryEntry[]>();
    for (const entry of entries) {
      const list = byDomain.get(entry.domain) ?? [];
      list.push(entry);
      byDomain.set(entry.domain, list);
    }
    const nodeIds: string[] = [];
    for (const [domain, items] of byDomain.entries()) {
      const top = items
        .sort((a, b) => b.visitCount - a.visitCount || b.lastVisitAt - a.lastVisitAt)
        .slice(0, 15);
      const body = top
        .map((it) => `- ${it.title} (${it.url}) — ${it.visitCount} visit(s), ${it.source}/${it.browser}`)
        .join('\n');
      const node = this.upsertNode({
        space: safeSpace,
        slug: `domain-${domain}`,
        title: `Browser History: ${domain}`,
        body,
        sourceUri: top[0]?.url,
      });
      nodeIds.push(node.id);
    }
    return { ingestedDomains: byDomain.size, ingestedEntries: entries.length, nodeIds, space: safeSpace };
  }

  // -------------------------------------------------------------------------
  // Work-Plan Task Rows (Monotonic Revision + Tombstone + 30d/200 Reclaim)
  // -------------------------------------------------------------------------

  listWorkPlanTasks(
    spaceId: string,
    workPlanId: string,
    opts?: { readonly includeTombstones?: boolean | undefined; readonly sinceRevision?: number | undefined },
  ): WorkPlanTaskRow[] {
    const rows = this.db.query<
      {
        space_id: string;
        work_plan_id: string;
        task_id: string;
        record_id: string;
        revision: number;
        updated_at: number;
        status: string | null;
        sort_order: number | null;
        task_json: string | null;
      },
      [string, string, number]
    >(`
      SELECT * FROM mod_knowledge_work_plan_tasks
      WHERE space_id = ? AND work_plan_id = ? AND revision > ?
      ORDER BY COALESCE(sort_order, 1e9) ASC, revision ASC
    `).all(spaceId, workPlanId, opts?.sinceRevision ?? 0);

    return rows
      .filter((r) => opts?.includeTombstones || r.task_json !== null)
      .map((r) => ({
        spaceId: r.space_id,
        workPlanId: r.work_plan_id,
        taskId: r.task_id,
        recordId: r.record_id,
        revision: r.revision,
        updatedAt: r.updated_at,
        ...(r.status ? { status: r.status } : {}),
        ...(r.sort_order !== null ? { sortOrder: r.sort_order } : {}),
        ...(r.task_json ? { task: JSON.parse(r.task_json) as Record<string, unknown> } : {}),
      }));
  }

  commitWorkPlanTasks(input: {
    readonly spaceId: string;
    readonly workPlanId: string;
    readonly upserts?: readonly {
      readonly taskId: string;
      readonly status?: string | undefined;
      readonly sortOrder?: number | undefined;
      readonly task: Record<string, unknown>;
    }[] | undefined;
    readonly deletes?: readonly string[] | undefined;
    readonly now?: number | undefined;
  }): { readonly revision: number; readonly upserted: number; readonly tombstoned: number; readonly reclaimed: number } {
    const now = input.now ?? Date.now();
    return this.db.transaction(() => {
      const metaMax = this.db.query<{ r: number }, [string, string]>(
        'SELECT last_revision AS r FROM mod_knowledge_work_plan_meta WHERE space_id = ? AND work_plan_id = ?',
      ).get(input.spaceId, input.workPlanId)?.r ?? 0;
      const rowMax = this.db.query<{ r: number | null }, [string, string]>(
        'SELECT MAX(revision) AS r FROM mod_knowledge_work_plan_tasks WHERE space_id = ? AND work_plan_id = ?',
      ).get(input.spaceId, input.workPlanId)?.r ?? 0;
      let rev = Math.max(metaMax, rowMax);
      let upserted = 0;
      let tombstoned = 0;

      for (const item of input.upserts ?? []) {
        rev += 1;
        const safeJson = redactLocalText(JSON.stringify(item.task));
        const recordId = `wpt_${randomUUID().slice(0, 12)}`;
        this.db.query(`
          INSERT INTO mod_knowledge_work_plan_tasks (
            space_id, work_plan_id, task_id, record_id, revision, updated_at, status, sort_order, task_json
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(space_id, work_plan_id, task_id) DO UPDATE SET
            revision = excluded.revision,
            updated_at = excluded.updated_at,
            status = excluded.status,
            sort_order = excluded.sort_order,
            task_json = excluded.task_json
        `).run(
          input.spaceId,
          input.workPlanId,
          item.taskId,
          recordId,
          rev,
          now,
          item.status ?? null,
          item.sortOrder ?? null,
          safeJson,
        );
        upserted += 1;
      }

      for (const delTaskId of input.deletes ?? []) {
        rev += 1;
        const updated = this.db.query(`
          UPDATE mod_knowledge_work_plan_tasks
          SET revision = ?, updated_at = ?, status = 'deleted', task_json = NULL
          WHERE space_id = ? AND work_plan_id = ? AND task_id = ?
        `).run(rev, now, input.spaceId, input.workPlanId, delTaskId).changes;
        if (updated === 0) {
          this.db.query(`
            INSERT INTO mod_knowledge_work_plan_tasks (
              space_id, work_plan_id, task_id, record_id, revision, updated_at, status, sort_order, task_json
            )
            VALUES (?, ?, ?, ?, ?, ?, 'deleted', NULL, NULL)
          `).run(input.spaceId, input.workPlanId, delTaskId, `wpt_${randomUUID().slice(0, 12)}`, rev, now);
        }
        tombstoned += 1;
      }

      // Reclaim finished tasks older than 30 days or beyond newest 200 finished items
      const finishedRows = this.db.query<{ task_id: string; status: string | null; updated_at: number }, [string, string]>(
        'SELECT task_id, status, updated_at FROM mod_knowledge_work_plan_tasks WHERE space_id = ? AND work_plan_id = ? AND task_json IS NOT NULL ORDER BY updated_at DESC',
      ).all(input.spaceId, input.workPlanId).filter((r) => r.status !== null && FINISHED_TASK_STATUSES.has(r.status.toLowerCase()));

      let reclaimed = 0;
      const cutoff = now - WORK_PLAN_RETENTION_MS;
      for (let i = 0; i < finishedRows.length; i += 1) {
        const row = finishedRows[i]!;
        if (i >= WORK_PLAN_MAX_FINISHED || row.updated_at < cutoff) {
          this.db.query(
            'DELETE FROM mod_knowledge_work_plan_tasks WHERE space_id = ? AND work_plan_id = ? AND task_id = ?',
          ).run(input.spaceId, input.workPlanId, row.task_id);
          reclaimed += 1;
        }
      }

      this.db.query(`
        INSERT INTO mod_knowledge_work_plan_meta (space_id, work_plan_id, last_revision)
        VALUES (?, ?, ?)
        ON CONFLICT(space_id, work_plan_id) DO UPDATE SET last_revision = MAX(last_revision, excluded.last_revision)
      `).run(input.spaceId, input.workPlanId, rev);

      return { revision: rev, upserted, tombstoned, reclaimed };
    })();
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
    const limit = Math.max(1, Math.min(200, opts?.limit ?? 80));
    const nodes = this.search(opts?.query ?? '', opts?.space, limit);
    const nodeIds = new Set(nodes.map((n) => n.id));
    const allEdges = this.db.query<
      { id: string; from_id: string; to_id: string; relation: string; created_at: number },
      []
    >('SELECT * FROM mod_knowledge_edges ORDER BY created_at DESC LIMIT 1000').all();
    const edges: KnowledgeEdge[] = allEdges
      .filter((e) => nodeIds.has(e.from_id) && nodeIds.has(e.to_id))
      .map((e) => ({ id: e.id, fromId: e.from_id, toId: e.to_id, relation: e.relation, createdAt: e.created_at }));
    const totalNodeCount = this.db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM mod_knowledge_nodes').get()?.c ?? nodes.length;
    const totalEdgeCount = this.db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM mod_knowledge_edges').get()?.c ?? edges.length;
    return { nodes, edges, totalNodeCount, totalEdgeCount };
  }

  buildPacket(opts: { readonly task: string; readonly space?: string | undefined; readonly budgetTokens?: number | undefined }): {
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
      this.db.query('DELETE FROM mod_knowledge_edges WHERE from_id = to_id').run();
    });
    tx();
  }

  deleteNode(id: string): boolean {
    if (this.vec0Available) {
      try { this.db.query('DELETE FROM mod_knowledge_vec0 WHERE node_id = ?').run(id); } catch { /* ignore */ }
    }
    const tx = this.db.transaction(() => {
      this.db.query('DELETE FROM mod_knowledge_vectors WHERE node_id = ?').run(id);
      this.db.query('DELETE FROM mod_knowledge_aliases WHERE canonical_node_id = ?').run(id);
      this.db.query('DELETE FROM mod_knowledge_edges WHERE from_id = ? OR to_id = ?').run(id, id);
      return this.db.query('DELETE FROM mod_knowledge_nodes WHERE id = ?').run(id).changes > 0;
    });
    return tx();
  }
}

export function createKnowledgeModule(
  db: Database,
  options?: {
    readonly judgmentPort?: (() => JudgmentPort | undefined) | undefined;
    readonly embeddingProvider?: EmbeddingProvider | undefined;
    readonly onReady?: ((store: KnowledgeGraphStore | null) => void) | undefined;
  },
): GoodVibesModule {
  let store: KnowledgeGraphStore | null = null;
  const getStore = (): KnowledgeGraphStore => {
    if (!store) store = new KnowledgeGraphStore(db, { embeddingProvider: options?.embeddingProvider });
    return store;
  };
  return defineModule({
    manifest: {
      id: 'mod-knowledge',
      name: 'Knowledge Graph & Wiki',
      version: '4.0.0-alpha.1',
      kind: 'tool-pack',
      description: 'Versioned knowledge nodes, vector retrieval, entity aliases, browser history ingestion, and work-plan rows',
      capabilities: [
        'knowledge.upsertNode',
        'knowledge.link',
        'knowledge.search',
        'knowledge.getNode',
        'knowledge.deleteNode',
        'knowledge.graph',
        'knowledge.packet',
        'knowledge.aliases.add',
        'knowledge.aliases.list',
        'knowledge.aliases.resolve',
        'knowledge.browserHistory.discover',
        'knowledge.browserHistory.ingest',
        'knowledge.workPlan.list',
        'knowledge.workPlan.commit',
        'knowledge.vectorStats',
        'knowledge.consolidate',
        'knowledge.rank',
      ],
    },
    setup(ctx) {
      const s = getStore();
      options?.onReady?.(s);

      ctx.registerRpc({
        method: 'knowledge.upsertNode',
        riskClass: 'write',
        description: 'Create or revise a knowledge graph node and update its vector embedding',
        inputSchema: z.object({
          space: z.string().trim().min(1).optional(),
          slug: z.string().trim().min(1).optional(),
          title: z.string().trim().min(1),
          body: z.string(),
          sourceUri: z.string().optional(),
        }),
        handler: async (p) => {
          const node = getStore().upsertNode(p);
          await getStore().indexNodes([node]).catch(() => {});
          return node;
        },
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
        description: 'Hybrid FTS5 + vector search over knowledge nodes across spaces',
        inputSchema: z.object({ query: z.string(), space: z.string().optional(), limit: z.number().int().positive().max(100).optional() }),
        handler: async (p) => {
          const hits = await getStore().hybridSearch(p.query, { space: p.space, limit: p.limit ?? 20 });
          return { nodes: hits.map((h) => h.node), hits };
        },
      });
      ctx.registerRpc({
        method: 'knowledge.vectorStats',
        riskClass: 'read',
        description: 'Inspect knowledge graph vector backend and embedding index status',
        inputSchema: z.object({}).optional(),
        handler: async () => getStore().vectorStats(),
      });
      ctx.registerRpc({
        method: 'knowledge.aliases.add',
        riskClass: 'write',
        description: 'Bind an entity alias to a canonical knowledge node',
        inputSchema: z.object({
          space: z.string().optional(),
          alias: z.string().trim().min(1),
          canonicalNodeId: z.string().min(1),
          confidence: z.number().min(0).max(1).optional(),
        }),
        handler: async (p) => getStore().addAlias(p),
      });
      ctx.registerRpc({
        method: 'knowledge.aliases.list',
        riskClass: 'read',
        description: 'List stored entity aliases',
        inputSchema: z.object({ space: z.string().optional() }).optional(),
        handler: async (p) => ({ aliases: getStore().listAliases(p?.space) }),
      });
      ctx.registerRpc({
        method: 'knowledge.aliases.resolve',
        riskClass: 'read',
        description: 'Resolve an entity name or abbreviation to its canonical knowledge node via alias table or System One',
        inputSchema: z.object({
          name: z.string().trim().min(1),
          context: z.string().optional(),
          space: z.string().optional(),
        }),
        handler: async (p) => getStore().resolveAlias({ ...p, judgmentPort: options?.judgmentPort?.() }),
      });
      ctx.registerRpc({
        method: 'knowledge.browserHistory.discover',
        riskClass: 'read',
        description: 'Discover local browser profiles (Chromium, Firefox, Safari families) available for read-only history ingestion',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ profiles: discoverBrowserProfiles() }),
      });
      ctx.registerRpc({
        method: 'knowledge.browserHistory.ingest',
        riskClass: 'write',
        description: 'Safely copy and ingest local browser history & bookmarks into redacted knowledge nodes',
        inputSchema: z.object({
          profileIds: z.array(z.string().min(1)).optional(),
          limitPerProfile: z.number().int().positive().max(1000).optional(),
          sinceMs: z.number().int().nonnegative().optional(),
          space: z.string().trim().min(1).optional(),
        }).optional(),
        handler: async (p) => {
          const all: DiscoveredBrowserProfile[] = discoverBrowserProfiles();
          const selected = p?.profileIds && p.profileIds.length > 0
            ? all.filter((prof) => p.profileIds!.includes(prof.id))
            : all;
          const entries: BrowserHistoryEntry[] = [];
          for (const prof of selected) {
            entries.push(...readBrowserProfileEntries(prof, { limit: p?.limitPerProfile ?? 150, sinceMs: p?.sinceMs }));
          }
          return {
            profilesScanned: selected.length,
            ...getStore().ingestBrowserEntries(entries, p?.space ?? 'browser-history'),
          };
        },
      });
      ctx.registerRpc({
        method: 'knowledge.workPlan.list',
        riskClass: 'read',
        description: 'List structured work-plan task rows for a space and plan',
        inputSchema: z.object({
          spaceId: z.string().min(1),
          workPlanId: z.string().min(1),
          includeTombstones: z.boolean().optional(),
          sinceRevision: z.number().int().nonnegative().optional(),
        }),
        handler: async (p) => ({
          tasks: getStore().listWorkPlanTasks(p.spaceId, p.workPlanId, {
            includeTombstones: p.includeTombstones,
            sinceRevision: p.sinceRevision,
          }),
        }),
      });
      ctx.registerRpc({
        method: 'knowledge.workPlan.commit',
        riskClass: 'write',
        description: 'Atomically upsert/tombstone work-plan tasks with monotonic revision and finished-task reclamation',
        inputSchema: z.object({
          spaceId: z.string().min(1),
          workPlanId: z.string().min(1),
          upserts: z.array(z.object({
            taskId: z.string().min(1),
            status: z.string().optional(),
            sortOrder: z.number().optional(),
            task: z.record(z.unknown()),
          })).optional(),
          deletes: z.array(z.string().min(1)).optional(),
        }),
        handler: async (p) => getStore().commitWorkPlanTasks(p),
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
        description: 'Delete a knowledge node and cascade-delete its edges',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => ({ deleted: getStore().deleteNode(p.id) }),
      });
      ctx.registerRpc({
        method: 'knowledge.rank',
        riskClass: 'read',
        description: 'Select retrieval scope and rank candidate knowledge nodes or text snippets via System One batteries',
        inputSchema: z.object({
          query: z.string().trim().min(1),
          candidates: z.array(z.string().min(1)).max(20).optional(),
          space: z.string().optional(),
          limit: z.number().int().min(1).max(20).optional(),
        }),
        handler: async (p) => {
          const storeNodes = p.candidates && p.candidates.length > 0
            ? []
            : (await getStore().hybridSearch(p.query, { space: p.space, limit: p.limit ?? 8 })).map((h) => h.node);
          const items: Array<{ readonly text: string; readonly node?: KnowledgeNode | undefined }> =
            p.candidates && p.candidates.length > 0
              ? p.candidates.map((text) => ({ text }))
              : storeNodes.map((node) => ({ text: `${node.title}: ${node.body.slice(0, 400)}`, node }));
          const port = options?.judgmentPort?.();
          if (!port || items.length === 0) {
            return {
              evaluatedBy: 'classic',
              scope: 'both',
              ranked: items.map((it) => ({ ...(it.node ? { node: it.node } : { candidate: it.text }), relevance: 2 })),
            };
          }
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(new Error('Knowledge rank timed out')), 15_000);
          (timer as unknown as { unref?: () => void }).unref?.();
          try {
            const scopeRun = await scopeSelectionBattery.run(port, { prompt: redactLocalText(p.query) }, { site: 'mod-knowledge.rank', signal: controller.signal });
            const scope = scopeRun.readings.scope.choice;
            scopeRun.recordAction(`knowledge:scope:${scope}`);
            if (scope === 'none') return { evaluatedBy: 'system-one', scope, ranked: [] };
            const scored: Array<{ readonly node?: KnowledgeNode | undefined; readonly candidate?: string | undefined; readonly relevance: number }> = [];
            for (const it of items.slice(0, 6)) {
              const rankRun = await contentRankBattery.run(
                port,
                { query: redactLocalText(p.query), candidate: redactLocalText(it.text) },
                { site: 'mod-knowledge.rank', signal: controller.signal },
              );
              scored.push({
                ...(it.node ? { node: it.node } : { candidate: it.text }),
                relevance: rankRun.readings.relevance.level,
              });
            }
            scored.sort((a, b) => b.relevance - a.relevance);
            return { evaluatedBy: 'system-one', scope, ranked: scored };
          } finally {
            clearTimeout(timer);
          }
        },
      });
      ctx.registerTool?.({
        name: 'knowledge_search',
        description: 'Search the local GoodVibes Knowledge Graph using hybrid FTS5 + semantic vectors.',
        riskClass: 'read',
        inputSchema: z.object({ query: z.string(), space: z.string().optional(), limit: z.number().int().positive().max(20).optional() }),
        activityLabel: (i) => `Searching knowledge graph for "${String((i as { query?: unknown })?.query ?? '')}"`,
        execute: async (input) => {
          const parsed = input as { query: string; space?: string; limit?: number };
          const hits = await getStore().hybridSearch(parsed.query, { space: parsed.space, limit: parsed.limit ?? 8 });
          return {
            output: hits.map((h) => `[${h.node.id} | ${h.node.space}/${h.node.slug} rev ${h.node.revision}] ${h.node.title}\n${h.node.body}`).join('\n\n') || 'No matching knowledge nodes.',
            detail: `${hits.length} nodes`,
          };
        },
      });
      ctx.registerTool?.({
        name: 'knowledge_alias_resolve',
        description: 'Resolve an entity name or alias to its canonical node in the Knowledge Graph.',
        riskClass: 'read',
        inputSchema: z.object({ name: z.string().min(1), context: z.string().optional(), space: z.string().optional() }),
        activityLabel: (i) => `Resolving knowledge alias "${String((i as { name?: unknown })?.name ?? '')}"`,
        execute: async (input) => {
          const parsed = input as { name: string; context?: string; space?: string };
          const res = await getStore().resolveAlias({ ...parsed, judgmentPort: options?.judgmentPort?.() });
          return {
            output: res.resolved && res.node
              ? `Resolved "${parsed.name}" -> [${res.node.id}] ${res.node.title} (via ${res.via}, confidence ${res.confidence.toFixed(2)})`
              : `No canonical knowledge node found for "${parsed.name}".`,
            detail: res.via,
          };
        },
      });
      ctx.registerTool?.({
        name: 'knowledge_work_plan_commit',
        description: 'Commit structured work-plan task updates or tombstones into the Knowledge Graph work-plan store.',
        riskClass: 'write',
        inputSchema: z.object({
          spaceId: z.string().min(1),
          workPlanId: z.string().min(1),
          upserts: z.array(z.object({
            taskId: z.string().min(1),
            status: z.string().optional(),
            sortOrder: z.number().optional(),
            task: z.record(z.unknown()),
          })).optional(),
          deletes: z.array(z.string().min(1)).optional(),
        }),
        activityLabel: (i) => `Updating work plan "${String((i as { workPlanId?: unknown })?.workPlanId ?? '')}"`,
        execute: async (input) => {
          const parsed = input as {
            spaceId: string;
            workPlanId: string;
            upserts?: Array<{ taskId: string; status?: string; sortOrder?: number; task: Record<string, unknown> }>;
            deletes?: string[];
          };
          const res = getStore().commitWorkPlanTasks(parsed);
          return {
            output: `Committed work plan ${parsed.workPlanId} at revision ${res.revision} (+${res.upserted} upserted, ${res.tombstoned} deleted, ${res.reclaimed} reclaimed).`,
            detail: `rev ${res.revision}`,
          };
        },
      });
    },
    dispose() {
      options?.onReady?.(null);
    },
  });
}

export * from './batteries.ts';
export * from './browser-history.ts';
export * from './turn-injection.ts';
