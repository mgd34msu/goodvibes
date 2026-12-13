import { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import type { JudgmentPort } from '@goodvibes/judgment';
import { redactLocalText, redactValue } from '@goodvibes/redaction';
import {
  CODE_VECTOR_DIMS,
  HASHED_EMBEDDING_PROVIDER,
  distanceToSimilarity,
  embeddingSpaceKey,
  encodeEmbeddingBlob,
  loadSqliteVecOrFallback,
  normalizeVector,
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
import { isUntrustedKnowledgeSpace } from './turn-injection.ts';

export interface KnowledgeNode {
  readonly id: string;
  readonly space: string;
  readonly slug: string;
  readonly title: string;
  readonly body: string;
  readonly sourceUri?: string | undefined;
  readonly writtenBy?: string | undefined;
  readonly revision: number;
  readonly updatedAt: number;
}

interface RawKnowledgeNodeRow {
  readonly id: string;
  readonly space: string;
  readonly slug: string;
  readonly title: string;
  readonly body: string;
  readonly source_uri: string | null;
  readonly written_by?: string | null | undefined;
  readonly revision: number;
  readonly updated_at: number;
}

function rowToKnowledgeNode(r: RawKnowledgeNodeRow): KnowledgeNode {
  return {
    id: r.id,
    space: r.space,
    slug: r.slug,
    title: r.title,
    body: r.body,
    ...(r.source_uri ? { sourceUri: r.source_uri } : {}),
    ...(r.written_by ? { writtenBy: r.written_by } : {}),
    revision: r.revision,
    updatedAt: r.updated_at,
  };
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

function safeParseJsonRecord(raw: string | null): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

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
        written_by TEXT,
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
    this.migrateColumns();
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

  private migrateColumns(): void {
    const cols = new Set(
      this.db.query<{ name: string }, []>('PRAGMA table_info(mod_knowledge_nodes)').all().map((c) => c.name),
    );
    if (!cols.has('written_by')) {
      this.db.exec('ALTER TABLE mod_knowledge_nodes ADD COLUMN written_by TEXT');
    }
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
    const spaceChanged = (prevSpace !== undefined && prevSpace !== activeSpace) || hasForeignVecs;
    if (spaceChanged) {
      this.db.query('DELETE FROM mod_knowledge_vectors WHERE space_id != ?').run(activeSpace);
    }
    if (this.vec0Available) {
      try {
        let needsResync = spaceChanged;
        if (!needsResync) {
          const activeIds = new Set(
            this.db.query<{ node_id: string }, [string]>(
              'SELECT node_id FROM mod_knowledge_vectors WHERE space_id = ?',
            ).all(activeSpace).map((r) => r.node_id),
          );
          const vec0Rows = this.db.query<{ node_id: string }, []>(
            'SELECT node_id FROM mod_knowledge_vec0',
          ).all();
          const vec0Ids = new Set(vec0Rows.map((r) => r.node_id));
          if (vec0Rows.length !== activeIds.size || vec0Ids.size !== activeIds.size) {
            needsResync = true;
          } else {
            for (const id of vec0Ids) {
              if (!activeIds.has(id)) {
                needsResync = true;
                break;
              }
            }
          }
        }
        if (needsResync) {
          this.db.exec('DELETE FROM mod_knowledge_vec0');
          const activeRows = this.db.query<{ node_id: string; embedding: Uint8Array }, [string]>(
            'SELECT node_id, embedding FROM mod_knowledge_vectors WHERE space_id = ?',
          ).all(activeSpace);
          for (const row of activeRows) {
            try {
              this.db.query('INSERT INTO mod_knowledge_vec0 (node_id, embedding) VALUES (?, ?)').run(row.node_id, row.embedding);
            } catch { /* ignore incompatible dim */ }
          }
        }
      } catch { /* ignore */ }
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
    readonly writtenBy?: string | undefined;
  }): KnowledgeNode {
    const space = input.space?.trim() || 'default';
    const title = redactLocalText(input.title.trim());
    const slug = toSlug(input.slug !== undefined ? redactLocalText(input.slug) : title);
    const body = redactLocalText(input.body);
    const safeSourceUri = input.sourceUri !== undefined ? redactLocalText(input.sourceUri.trim()) : undefined;
    const safeWrittenBy = input.writtenBy !== undefined && input.writtenBy.trim()
      ? redactLocalText(input.writtenBy.trim())
      : undefined;
    const updatedAt = Date.now();
    const candidateId = `kn_${randomUUID().slice(0, 10)}`;

    const row = this.db.query<
      { id: string; revision: number },
      [string, string, string, string, string, string | null, string | null, number]
    >(`
      INSERT INTO mod_knowledge_nodes (id, space, slug, title, body, source_uri, written_by, revision, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)
      ON CONFLICT(space, slug) DO UPDATE SET
        title = excluded.title,
        body = excluded.body,
        source_uri = excluded.source_uri,
        written_by = excluded.written_by,
        revision = mod_knowledge_nodes.revision + 1,
        updated_at = excluded.updated_at
      RETURNING id, revision
    `).get(candidateId, space, slug, title, body, safeSourceUri ?? null, safeWrittenBy ?? null, updatedAt)!;

    const node: KnowledgeNode = {
      id: row.id,
      space,
      slug,
      title,
      body,
      ...(safeSourceUri !== undefined ? { sourceUri: safeSourceUri } : {}),
      ...(safeWrittenBy !== undefined ? { writtenBy: safeWrittenBy } : {}),
      revision: row.revision,
      updatedAt,
    };
    return node;
  }

  async indexNodes(nodes: readonly KnowledgeNode[], signal?: AbortSignal): Promise<number> {
    if (nodes.length === 0 || signal?.aborted) return 0;
    const provider = this.provider;
    const spaceId = embeddingSpaceKey(provider);
    const texts = nodes.map((n) => `${n.title}\n${n.slug}\n${n.body.slice(0, 2000)}`);
    const vectors = await provider.embedBatch(texts, signal);
    if (signal?.aborted) return 0;
    const now = Date.now();
    const tx = this.db.transaction(() => {
      if (signal?.aborted || embeddingSpaceKey(this.provider) !== spaceId) return 0;
      let indexed = 0;
      const revStmt = this.db.query<{ revision: number }, [string]>('SELECT revision FROM mod_knowledge_nodes WHERE id = ?');
      for (let i = 0; i < nodes.length; i += 1) {
        const node = nodes[i]!;
        const vec = vectors[i];
        if (!vec) continue;
        // Guard against concurrent deletion or update during async embedBatch (prevents FK violation or stale overwrite)
        const currentRow = revStmt.get(node.id);
        if (!currentRow || currentRow.revision !== node.revision) continue;
        const normalized = normalizeVector(vec, CODE_VECTOR_DIMS);
        const blob = encodeEmbeddingBlob(normalized, CODE_VECTOR_DIMS);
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
        indexed += 1;
      }
      return indexed;
    });
    return tx();
  }

  async reindexStale(limit = 500, signal?: AbortSignal): Promise<number> {
    if (signal?.aborted) return 0;
    const spaceId = embeddingSpaceKey(this.provider);
    const rows = this.db.query<RawKnowledgeNodeRow, [string, number]>(`
      SELECT k.*
      FROM mod_knowledge_nodes k
      LEFT JOIN mod_knowledge_vectors v ON v.node_id = k.id
      WHERE v.node_id IS NULL OR v.space_id != ? OR v.revision != k.revision
      ORDER BY k.updated_at DESC, k.rowid DESC
      LIMIT ?
    `).all(spaceId, limit);
    return this.indexNodes(rows.map(rowToKnowledgeNode), signal);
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
    opts?: {
      readonly space?: string | undefined;
      readonly limit?: number | undefined;
      readonly mode?: 'hybrid' | 'lexical' | 'semantic' | undefined;
      readonly signal?: AbortSignal | undefined;
    },
  ): Promise<Array<{ readonly node: KnowledgeNode; readonly score: number; readonly vectorSimilarity?: number | undefined }>> {
    if (opts?.signal?.aborted) return [];
    const limit = Math.max(1, Math.min(100, opts?.limit ?? 20));
    const mode = opts?.mode ?? 'hybrid';
    const trimmed = query.trim();
    if (trimmed && mode !== 'lexical') {
      try {
        await this.reindexStale(250, opts?.signal);
      } catch {
        // Degrade gracefully to FTS5 lexical retrieval when embedding provider fails
      }
      if (opts?.signal?.aborted) return [];
    }

    const lexNodes = mode !== 'semantic' ? this.search(trimmed, opts?.space, limit * 2) : [];
    const lexScores = new Map<string, number>();
    lexNodes.forEach((n, idx) => lexScores.set(n.id, 1 / (1 + idx)));

    const vecScores = new Map<string, number>();
    if (trimmed && mode !== 'lexical') {
      try {
        let queryProvider = this.provider;
        let querySpaceId = embeddingSpaceKey(queryProvider);
        let [qVec] = await queryProvider.embedBatch([trimmed], opts?.signal);
        if (opts?.signal?.aborted) return [];
        if (embeddingSpaceKey(this.provider) !== querySpaceId) {
          queryProvider = this.provider;
          querySpaceId = embeddingSpaceKey(queryProvider);
          [qVec] = await queryProvider.embedBatch([trimmed], opts?.signal);
          if (opts?.signal?.aborted) return [];
        }
        if (qVec && embeddingSpaceKey(this.provider) === querySpaceId) {
          const spaceId = querySpaceId;
          const qNormalized = normalizeVector(qVec, CODE_VECTOR_DIMS);
          let vec0Queried = false;
          if (this.vec0Available && !opts?.space) {
            try {
              const qBlob = encodeEmbeddingBlob(qNormalized, CODE_VECTOR_DIMS);
              const knn = this.db.query<{ node_id: string; distance: number }, [Uint8Array, number]>(
                'SELECT node_id, distance FROM mod_knowledge_vec0 WHERE embedding MATCH ? AND k = ?',
              ).all(qBlob, limit * 2);
              vec0Queried = true;
              for (const row of knn) {
                const sim = distanceToSimilarity(row.distance);
                if (sim > 0.05) vecScores.set(row.node_id, sim);
              }
            } catch { /* fall back to pure-ts cosine */ }
          }
          if (!vec0Queried) {
            const rows = this.db.query<
              { node_id: string; embedding: Uint8Array },
              [string, string | null, string | null]
            >(`
              SELECT v.node_id, v.embedding
              FROM mod_knowledge_vectors v
              JOIN mod_knowledge_nodes k ON k.id = v.node_id
              WHERE v.space_id = ? AND (? IS NULL OR k.space = ?)
            `).all(spaceId, opts?.space ?? null, opts?.space ?? null);
            if (rows.length > 0) {
              const entries = rows.map((r, idx) => ({ rowid: idx, embedding: r.embedding }));
              for (const hit of topKCosineSearch(qNormalized, entries, limit * 2)) {
                const nid = rows[hit.rowid]?.node_id;
                if (nid && hit.similarity > 0.05) vecScores.set(nid, hit.similarity);
              }
            }
          }
        }
      } catch {
        // Degrade gracefully to FTS5 lexical retrieval when embedding provider fails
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
    return out.sort((a, b) => b.score - a.score || b.node.updatedAt - a.node.updatedAt || a.node.id.localeCompare(b.node.id)).slice(0, limit);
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
        >('SELECT * FROM mod_knowledge_aliases WHERE space = ? ORDER BY created_at DESC, rowid DESC').all(space)
      : this.db.query<
          { alias_norm: string; space: string; canonical_node_id: string; alias_display: string; confidence: number; created_at: number },
          []
        >('SELECT * FROM mod_knowledge_aliases ORDER BY created_at DESC, rowid DESC').all();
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
    readonly persist?: boolean | undefined;
    readonly signal?: AbortSignal | undefined;
  }): Promise<{
    readonly resolved: boolean;
    readonly via: 'alias-table' | 'exact-title' | 'system-one' | 'none';
    readonly node?: KnowledgeNode | undefined;
    readonly confidence: number;
  }> {
    if (input.signal?.aborted) return { resolved: false, via: 'none', confidence: 0 };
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
        if (input.signal?.aborted) return { resolved: false, via: 'none', confidence: 0 };
        const controller = new AbortController();
        const onExternalAbort = (): void => {
          controller.abort(input.signal?.reason ?? new Error('Entity alias resolution aborted'));
        };
        input.signal?.addEventListener('abort', onExternalAbort, { once: true });
        const timer = setTimeout(() => controller.abort(new Error('Entity alias resolution timed out')), 8_000);
        (timer as unknown as { unref?: () => void }).unref?.();
        try {
          const run = await entityAliasBattery.run(
            input.judgmentPort,
            {
              entityA: { name: redactLocalText(input.name), context: redactLocalText(input.context ?? '') },
              entityB: { name: redactLocalText(c.title), context: redactLocalText(c.body).slice(0, 260) },
            },
            { site: 'mod-knowledge.entity-alias', signal: controller.signal },
          );
          if (input.signal?.aborted) {
            return { resolved: false, via: 'none', confidence: 0 };
          }
          const matched = run.readings.same_entity.outcome === 'act' && run.readings.same_entity.verdict === 'yes';
          run.recordAction(matched ? 'knowledge:alias:match' : 'knowledge:alias:no-match');
          if (matched) {
            if (input.persist === true && !input.signal?.aborted) {
              this.addAlias({ space, alias: input.name, canonicalNodeId: c.id, confidence: run.readings.same_entity.probability });
            }
            return { resolved: true, via: 'system-one', node: c, confidence: run.readings.same_entity.probability };
          }
        } catch {
          // Continue to next candidate
        } finally {
          clearTimeout(timer);
          input.signal?.removeEventListener('abort', onExternalAbort);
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
      .map((r) => {
        const parsedTask = safeParseJsonRecord(r.task_json);
        return {
          spaceId: r.space_id,
          workPlanId: r.work_plan_id,
          taskId: r.task_id,
          recordId: r.record_id,
          revision: r.revision,
          updatedAt: r.updated_at,
          ...(r.status ? { status: r.status } : {}),
          ...(r.sort_order !== null ? { sortOrder: r.sort_order } : {}),
          ...(parsedTask ? { task: parsedTask } : {}),
        };
      });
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
        const safeJson = JSON.stringify(redactValue(item.task, 'local'));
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
          item.status !== undefined ? redactLocalText(item.status) : null,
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
        'SELECT task_id, status, updated_at FROM mod_knowledge_work_plan_tasks WHERE space_id = ? AND work_plan_id = ? AND task_json IS NOT NULL ORDER BY updated_at DESC, revision DESC, rowid DESC',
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
    const rel = redactLocalText(relation.trim());
    if (!rel) {
      throw new Error('Knowledge edge relation is required');
    }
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
    let edges: KnowledgeEdge[] = [];
    if (nodes.length > 0) {
      const nodeIdList = nodes.map((n) => n.id);
      const placeholders = nodeIdList.map(() => '?').join(', ');
      const edgeRows = this.db.query<
        { id: string; from_id: string; to_id: string; relation: string; created_at: number },
        string[]
      >(
        `SELECT * FROM mod_knowledge_edges WHERE from_id IN (${placeholders}) AND to_id IN (${placeholders}) ORDER BY created_at DESC, rowid DESC LIMIT 1000`,
      ).all(...nodeIdList, ...nodeIdList);
      edges = edgeRows.map((e) => ({
        id: e.id,
        fromId: e.from_id,
        toId: e.to_id,
        relation: e.relation,
        createdAt: e.created_at,
      }));
    }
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
      const safeTitle = redactLocalText(node.title);
      const snippet = redactLocalText(node.body).slice(0, 1200);
      const est = Math.max(1, Math.ceil((safeTitle.length + snippet.length) / 4));
      if (usedTokens + est > budget) {
        droppedCount += 1;
        continue;
      }
      usedTokens += est;
      items.push({ id: node.id, space: node.space, slug: node.slug, title: safeTitle, snippet, estimatedTokens: est });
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
    const r = this.db.query<RawKnowledgeNodeRow, [string]>('SELECT * FROM mod_knowledge_nodes WHERE id = ?').get(id);
    if (!r) return undefined;
    const edges = this.db.query<
      { id: string; from_id: string; to_id: string; relation: string; created_at: number },
      [string, string]
    >('SELECT * FROM mod_knowledge_edges WHERE from_id = ? OR to_id = ? ORDER BY created_at DESC, rowid DESC').all(id, id).map((e) => ({
      id: e.id,
      fromId: e.from_id,
      toId: e.to_id,
      relation: e.relation,
      createdAt: e.created_at,
    }));
    return {
      node: rowToKnowledgeNode(r),
      edges,
    };
  }

  search(query: string, space?: string, limit = 20): KnowledgeNode[] {
    const terms = query.trim().split(/\s+/).filter(Boolean);
    if (terms.length > 0) {
      const ftsExpr = terms.map((t) => `"${t.replace(/"/g, '""')}"*`).join(' OR ');
      try {
        const ftsRows = this.db.query<RawKnowledgeNodeRow, [string, string | null, string | null, number]>(`
          SELECT k.*
          FROM mod_knowledge_fts f
          JOIN mod_knowledge_nodes k ON k.rowid = f.rowid
          WHERE mod_knowledge_fts MATCH ?
            AND (? IS NULL OR k.space = ?)
          ORDER BY bm25(mod_knowledge_fts), k.updated_at DESC, k.rowid DESC
          LIMIT ?
        `).all(ftsExpr, space ?? null, space ?? null, limit);
        if (ftsRows.length > 0) {
          return ftsRows.map(rowToKnowledgeNode);
        }
      } catch {
        // Fallback to substring scan
      }
    }

    const rows = space
      ? this.db.query<RawKnowledgeNodeRow, [string]>(
          'SELECT * FROM mod_knowledge_nodes WHERE space = ? ORDER BY updated_at DESC, rowid DESC LIMIT 1000',
        ).all(space)
      : this.db.query<RawKnowledgeNodeRow, []>(
          'SELECT * FROM mod_knowledge_nodes ORDER BY updated_at DESC, rowid DESC LIMIT 1000',
        ).all();
    const lowerTerms = terms.map((t) => t.toLowerCase());
    const nodes: KnowledgeNode[] = rows.map(rowToKnowledgeNode);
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

  listSpaces(prefix?: string): string[] {
    if (prefix) {
      return this.db.query<{ space: string }, [string, string]>(
        'SELECT DISTINCT space FROM mod_knowledge_nodes WHERE substr(space, 1, length(?)) = ? ORDER BY space ASC',
      ).all(prefix, prefix).map((r) => r.space);
    }
    return this.db.query<{ space: string }, []>(
      'SELECT DISTINCT space FROM mod_knowledge_nodes ORDER BY space ASC',
    ).all().map((r) => r.space);
  }

  repointAliases(fromNodeId: string, toNodeId: string): void {
    this.db.query('UPDATE mod_knowledge_aliases SET canonical_node_id = ? WHERE canonical_node_id = ?').run(
      toNodeId,
      fromNodeId,
    );
  }

  repointEdges(fromNodeId: string, toNodeId: string): void {
    const tx = this.db.transaction(() => {
      this.db.query('UPDATE mod_knowledge_edges SET from_id = ? WHERE from_id = ?').run(toNodeId, fromNodeId);
      this.db.query('UPDATE mod_knowledge_edges SET to_id = ? WHERE to_id = ?').run(toNodeId, fromNodeId);
      this.db.query('DELETE FROM mod_knowledge_edges WHERE from_id = to_id').run();
    });
    tx();
  }

  consolidate(space?: string): { readonly merged: number } {
    const rows = space
      ? this.db.query<RawKnowledgeNodeRow, [string]>(
          'SELECT * FROM mod_knowledge_nodes WHERE space = ? ORDER BY updated_at DESC, rowid DESC',
        ).all(space)
      : this.db.query<RawKnowledgeNodeRow, []>(
          'SELECT * FROM mod_knowledge_nodes ORDER BY updated_at DESC, rowid DESC',
        ).all();

    const all: KnowledgeNode[] = rows.map(rowToKnowledgeNode);

    const deletedIds: string[] = [];
    const merged = this.db.transaction(() => {
      const byKey = new Map<string, KnowledgeNode>();
      let count = 0;
      for (const n of all) {
        const key = `${n.space}::${n.title.trim().toLowerCase()}`;
        const prev = byKey.get(key);
        if (!prev) {
          byKey.set(key, n);
        } else {
          const combinedBody = prev.body.includes(n.body) ? prev.body : `${prev.body}\n\n---\n${n.body}`;
          const mergedWrittenBy = (prev.writtenBy && prev.writtenBy !== 'owner')
            ? prev.writtenBy
            : (n.writtenBy && n.writtenBy !== 'owner')
              ? n.writtenBy
              : (prev.writtenBy ?? n.writtenBy);
          const updated = this.upsertNode({
            space: prev.space,
            slug: prev.slug,
            title: prev.title,
            body: combinedBody,
            sourceUri: prev.sourceUri,
            ...(mergedWrittenBy !== undefined ? { writtenBy: mergedWrittenBy } : {}),
          });
          byKey.set(key, updated);
          this.db.query('UPDATE mod_knowledge_edges SET from_id = ? WHERE from_id = ?').run(updated.id, n.id);
          this.db.query('UPDATE mod_knowledge_edges SET to_id = ? WHERE to_id = ?').run(updated.id, n.id);
          this.db.query('DELETE FROM mod_knowledge_edges WHERE from_id = to_id').run();
          this.db.query('UPDATE mod_knowledge_aliases SET canonical_node_id = ? WHERE canonical_node_id = ?').run(updated.id, n.id);
          this.db.query('DELETE FROM mod_knowledge_vectors WHERE node_id = ?').run(n.id);
          this.db.query('DELETE FROM mod_knowledge_edges WHERE from_id = ? OR to_id = ?').run(n.id, n.id);
          this.db.query('DELETE FROM mod_knowledge_nodes WHERE id = ?').run(n.id);
          deletedIds.push(n.id);
          count += 1;
        }
      }
      return count;
    })();

    if (this.vec0Available && deletedIds.length > 0) {
      for (const id of deletedIds) {
        try { this.db.query('DELETE FROM mod_knowledge_vec0 WHERE node_id = ?').run(id); } catch { /* ignore */ }
      }
    }
    return { merged };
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
    readonly getCallerPrincipal?: (() => { readonly kind: 'owner' | 'device'; readonly deviceId?: string | undefined } | undefined) | undefined;
    readonly isNonOwnerSession?: ((sessionId: string) => boolean) | undefined;
    readonly getSessionProjectId?: ((sessionId: string) => string | undefined) | undefined;
    readonly onUntrustedRead?: ((info: { readonly sessionId: string; readonly origin: string; readonly content: string }) => void) | undefined;
    readonly embeddingProvider?: EmbeddingProvider | undefined;
    readonly onReady?: ((store: KnowledgeGraphStore | null) => void) | undefined;
  },
): GoodVibesModule {
  let store: KnowledgeGraphStore | null = null;
  let disposed = false;
  let generation = 0;
  let disposeController: AbortController | null = null;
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
      disposed = false;
      generation += 1;
      const gen = generation;
      disposeController?.abort(new Error('Knowledge module re-initialized'));
      const activeDisposeController = new AbortController();
      disposeController = activeDisposeController;
      const s = getStore();
      const isActive = (): boolean => !disposed && gen === generation && !activeDisposeController.signal.aborted;
      const assertActive = (): KnowledgeGraphStore => {
        if (!isActive()) {
          throw new Error('Knowledge module disposed');
        }
        return s;
      };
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
          writtenBy: z.string().optional(),
        }),
        handler: async (p) => {
          const activeStore = assertActive();
          const caller = options?.getCallerPrincipal?.();
          const upsertInput = caller?.kind === 'device'
            ? {
                ...p,
                writtenBy: `device:${caller.deviceId?.trim() || 'unknown'}`,
              }
            : p;
          const node = activeStore.upsertNode(upsertInput);
          if (isActive()) {
            await activeStore.indexNodes([node], activeDisposeController.signal).catch(() => {});
          }
          return node;
        },
      });
      ctx.registerRpc({
        method: 'knowledge.link',
        riskClass: 'write',
        description: 'Link two knowledge nodes with a typed relation',
        inputSchema: z.object({ fromId: z.string().min(1), toId: z.string().min(1), relation: z.string().trim().min(1) }),
        handler: async (p) => assertActive().link(p.fromId, p.toId, p.relation),
      });
      ctx.registerRpc({
        method: 'knowledge.getNode',
        riskClass: 'read',
        description: 'Read a knowledge node and its graph edges',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => assertActive().getNode(p.id) ?? null,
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
        handler: async (p) => assertActive().getGraph(p),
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
        handler: async (p) => assertActive().buildPacket(p),
      });
      ctx.registerRpc({
        method: 'knowledge.search',
        riskClass: 'read',
        description: 'Hybrid FTS5 + vector search over knowledge nodes across spaces',
        inputSchema: z.object({ query: z.string(), space: z.string().optional(), limit: z.number().int().positive().max(100).optional() }),
        handler: async (p) => {
          const hits = await assertActive().hybridSearch(p.query, {
            space: p.space,
            limit: p.limit ?? 20,
            signal: activeDisposeController.signal,
          });
          return { nodes: hits.map((h) => h.node), hits };
        },
      });
      ctx.registerRpc({
        method: 'knowledge.vectorStats',
        riskClass: 'read',
        description: 'Inspect knowledge graph vector backend and embedding index status',
        inputSchema: z.object({}).optional(),
        handler: async () => assertActive().vectorStats(),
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
        handler: async (p) => assertActive().addAlias(p),
      });
      ctx.registerRpc({
        method: 'knowledge.aliases.list',
        riskClass: 'read',
        description: 'List stored entity aliases',
        inputSchema: z.object({ space: z.string().optional() }).optional(),
        handler: async (p) => ({ aliases: assertActive().listAliases(p?.space) }),
      });
      ctx.registerRpc({
        method: 'knowledge.aliases.resolve',
        riskClass: 'write',
        description: 'Resolve an entity name or abbreviation to its canonical knowledge node via alias table or System One',
        inputSchema: z.object({
          name: z.string().trim().min(1),
          context: z.string().optional(),
          space: z.string().optional(),
          persist: z.boolean().optional(),
        }),
        handler: async (p) => assertActive().resolveAlias({
          ...p,
          persist: p.persist ?? true,
          judgmentPort: options?.judgmentPort?.(),
          signal: activeDisposeController.signal,
        }),
      });
      ctx.registerRpc({
        method: 'knowledge.browserHistory.discover',
        riskClass: 'read',
        description: 'Discover local browser profiles (Chromium, Firefox, Safari families) available for read-only history ingestion',
        inputSchema: z.object({}).optional(),
        handler: async () => {
          assertActive();
          return { profiles: discoverBrowserProfiles() };
        },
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
          const activeStore = assertActive();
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
            ...activeStore.ingestBrowserEntries(entries, p?.space ?? 'browser-history'),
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
          tasks: assertActive().listWorkPlanTasks(p.spaceId, p.workPlanId, {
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
        handler: async (p) => assertActive().commitWorkPlanTasks(p),
      });
      ctx.registerRpc({
        method: 'knowledge.consolidate',
        riskClass: 'write',
        description: 'Deduplicate/consolidate duplicate titles within a knowledge space',
        inputSchema: z.object({ space: z.string().optional() }).optional(),
        handler: async (p) => assertActive().consolidate(p?.space),
      });
      ctx.registerRpc({
        method: 'knowledge.deleteNode',
        riskClass: 'write',
        description: 'Delete a knowledge node and cascade-delete its edges',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => ({ deleted: assertActive().deleteNode(p.id) }),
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
          const activeStore = assertActive();
          const storeNodes = p.candidates && p.candidates.length > 0
            ? []
            : (await activeStore.hybridSearch(p.query, {
                space: p.space,
                limit: p.limit ?? 8,
                signal: activeDisposeController.signal,
              })).map((h) => h.node);
          if (!isActive()) {
            throw new Error('Knowledge module disposed');
          }
          const items: Array<{ readonly text: string; readonly node?: KnowledgeNode | undefined }> =
            p.candidates && p.candidates.length > 0
              ? p.candidates.map((text) => ({ text }))
              : storeNodes.map((node) => ({ text: `${redactLocalText(node.title)}: ${redactLocalText(node.body).slice(0, 400)}`, node }));
          const port = options?.judgmentPort?.();
          if (!port || items.length === 0) {
            return {
              evaluatedBy: 'classic',
              scope: 'both',
              ranked: items.map((it) => ({ ...(it.node ? { node: it.node } : { candidate: it.text }), relevance: 2 })),
            };
          }
          const controller = new AbortController();
          const onDisposeAbort = (): void => controller.abort(activeDisposeController.signal.reason ?? new Error('Knowledge module disposed'));
          activeDisposeController.signal.addEventListener('abort', onDisposeAbort, { once: true });
          const timer = setTimeout(() => controller.abort(new Error('Knowledge rank timed out')), 15_000);
          (timer as unknown as { unref?: () => void }).unref?.();
          try {
            const scopeRun = await scopeSelectionBattery.run(port, { prompt: redactLocalText(p.query) }, { site: 'mod-knowledge.rank', signal: controller.signal });
            if (!isActive()) throw new Error('Knowledge module disposed');
            const scopeActed = scopeRun.readings.scope.outcome === 'act';
            const scope = scopeActed ? scopeRun.readings.scope.choice : 'both';
            scopeRun.recordAction(`knowledge:scope:${scope}`);
            if (scopeActed && scope === 'none') return { evaluatedBy: 'system-one', scope, ranked: [] };
            const scoreLimit = p.limit ?? 8;
            const scored: Array<{ readonly node?: KnowledgeNode | undefined; readonly candidate?: string | undefined; readonly relevance: number }> = [];
            for (const it of items.slice(0, scoreLimit)) {
              if (!isActive()) throw new Error('Knowledge module disposed');
              const rankRun = await contentRankBattery.run(
                port,
                { query: redactLocalText(p.query), candidate: redactLocalText(it.text) },
                { site: 'mod-knowledge.rank', signal: controller.signal },
              );
              if (!isActive()) throw new Error('Knowledge module disposed');
              const relevance = rankRun.readings.relevance.level;
              rankRun.recordAction(`knowledge:rank:relevance:${relevance}`);
              scored.push({
                ...(it.node ? { node: it.node } : { candidate: it.text }),
                relevance,
              });
            }
            scored.sort((a, b) => b.relevance - a.relevance);
            const overflow = p.limit === undefined
              ? items.slice(scoreLimit).map((it) => ({
                  ...(it.node ? { node: it.node } : { candidate: it.text }),
                  relevance: 0,
                }))
              : [];
            return { evaluatedBy: 'system-one', scope, ranked: [...scored, ...overflow] };
          } finally {
            clearTimeout(timer);
            activeDisposeController.signal.removeEventListener('abort', onDisposeAbort);
          }
        },
      });
      ctx.registerTool?.({
        name: 'knowledge_search',
        description: 'Search the local GoodVibes Knowledge Graph using hybrid FTS5 + semantic vectors.',
        riskClass: 'read',
        inputSchema: z.object({ query: z.string(), space: z.string().optional(), limit: z.number().int().positive().max(20).optional() }),
        activityLabel: (i) => `Searching knowledge graph for "${String((i as { query?: unknown })?.query ?? '')}"`,
        execute: async (input, toolCtx) => {
          const activeStore = assertActive();
          const parsed = input as { query: string; space?: string; limit?: number };
          const sessionId = toolCtx?.sessionId ?? '';
          const nonOwner = Boolean(options?.isNonOwnerSession?.(sessionId));
          let effectiveSpace = parsed.space;
          let allowedSpace: string | undefined;
          if (nonOwner) {
            const projectId = sessionId ? options?.getSessionProjectId?.(sessionId)?.trim() : undefined;
            if (!projectId) {
              return {
                output: 'Non-owner session cannot search owner knowledge without a scoped project.',
                isError: true,
              };
            }
            allowedSpace = `project:${projectId}`;
            const requestedSpace = parsed.space?.trim();
            if (requestedSpace && requestedSpace !== allowedSpace) {
              return {
                output: `Non-owner session cannot search knowledge space "${requestedSpace}"; only "${allowedSpace}" is permitted.`,
                isError: true,
              };
            }
            effectiveSpace = allowedSpace;
          }
          const rawHits = await activeStore.hybridSearch(parsed.query, {
            space: effectiveSpace,
            limit: parsed.limit ?? 8,
            signal: activeDisposeController.signal,
          });
          const hits = allowedSpace ? rawHits.filter((h) => h.node.space === allowedSpace) : rawHits;
          const formatted = hits.map((h) => {
            const nonOwnerWriter = h.node.writtenBy && h.node.writtenBy !== 'owner' ? h.node.writtenBy : undefined;
            const isUntrusted = isUntrustedKnowledgeSpace(h.node.space) || Boolean(nonOwnerWriter);
            const untrustedTagSource = nonOwnerWriter ?? h.node.space;
            if (isUntrusted && toolCtx?.sessionId) {
              options?.onUntrustedRead?.({
                sessionId: toolCtx.sessionId,
                origin: `knowledge:${untrustedTagSource}`,
                content: `${h.node.title}\n${h.node.body}`,
              });
            }
            const tag = isUntrusted ? ` [external-agent:${untrustedTagSource}]` : '';
            return `[${h.node.id} | ${h.node.space}/${h.node.slug} rev ${h.node.revision}]${tag} ${h.node.title}\n${h.node.body}`;
          });
          return {
            output: formatted.join('\n\n') || 'No matching knowledge nodes.',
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
        execute: async (input, toolCtx) => {
          const activeStore = assertActive();
          const parsed = input as { name: string; context?: string; space?: string };
          const sessionId = toolCtx?.sessionId ?? '';
          const nonOwner = Boolean(options?.isNonOwnerSession?.(sessionId));
          let effectiveSpace = parsed.space;
          let allowedSpace: string | undefined;
          if (nonOwner) {
            const projectId = sessionId ? options?.getSessionProjectId?.(sessionId)?.trim() : undefined;
            if (!projectId) {
              return {
                output: 'Non-owner session cannot resolve knowledge aliases without a scoped project.',
                isError: true,
              };
            }
            allowedSpace = `project:${projectId}`;
            const requestedSpace = parsed.space?.trim();
            if (requestedSpace && requestedSpace !== allowedSpace) {
              return {
                output: `Non-owner session cannot resolve knowledge aliases in space "${requestedSpace}"; only "${allowedSpace}" is permitted.`,
                isError: true,
              };
            }
            effectiveSpace = allowedSpace;
          }
          const res = await activeStore.resolveAlias({
            ...parsed,
            space: effectiveSpace,
            persist: false,
            judgmentPort: options?.judgmentPort?.(),
            signal: activeDisposeController.signal,
          });
          if (res.resolved && res.node) {
            if (allowedSpace && res.node.space !== allowedSpace) {
              return {
                output: `Non-owner session cannot resolve alias "${parsed.name}" outside "${allowedSpace}".`,
                isError: true,
              };
            }
            const nonOwnerWriter = res.node.writtenBy && res.node.writtenBy !== 'owner' ? res.node.writtenBy : undefined;
            const isUntrusted = isUntrustedKnowledgeSpace(res.node.space) || Boolean(nonOwnerWriter);
            const untrustedTagSource = nonOwnerWriter ?? res.node.space;
            if (isUntrusted && toolCtx?.sessionId) {
              options?.onUntrustedRead?.({
                sessionId: toolCtx.sessionId,
                origin: `knowledge:${untrustedTagSource}`,
                content: `${res.node.title}\n${res.node.body}`,
              });
            }
            const tag = isUntrusted ? ` [external-agent:${untrustedTagSource}]` : '';
            return {
              output: `Resolved "${parsed.name}" -> [${res.node.id}]${tag} ${res.node.title} (via ${res.via}, confidence ${res.confidence.toFixed(2)})`,
              detail: res.via,
            };
          }
          return {
            output: `No canonical knowledge node found for "${parsed.name}".`,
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
        execute: async (input, toolCtx) => {
          const activeStore = assertActive();
          const parsed = input as {
            spaceId: string;
            workPlanId: string;
            upserts?: Array<{ taskId: string; status?: string; sortOrder?: number; task: Record<string, unknown> }>;
            deletes?: string[];
          };
          const sessionId = toolCtx?.sessionId ?? '';
          const nonOwner = Boolean(options?.isNonOwnerSession?.(sessionId));
          const normalizedSpaceId = parsed.spaceId.trim();
          if (nonOwner) {
            const projectId = sessionId ? options?.getSessionProjectId?.(sessionId)?.trim() : undefined;
            if (!projectId) {
              return {
                output: 'Non-owner session cannot commit work plan updates without a scoped project.',
                isError: true,
              };
            }
            const allowedSpace = `project:${projectId}`;
            if (normalizedSpaceId !== allowedSpace) {
              return {
                output: `Non-owner session cannot commit work plan updates in space "${normalizedSpaceId}"; only "${allowedSpace}" is permitted.`,
                isError: true,
              };
            }
          }
          const res = activeStore.commitWorkPlanTasks({ ...parsed, spaceId: normalizedSpaceId });
          return {
            output: `Committed work plan ${parsed.workPlanId} at revision ${res.revision} (+${res.upserted} upserted, ${res.tombstoned} deleted, ${res.reclaimed} reclaimed).`,
            detail: `rev ${res.revision}`,
          };
        },
      });
    },
    dispose() {
      disposed = true;
      generation += 1;
      disposeController?.abort(new Error('Knowledge module disposed'));
      disposeController = null;
      store = null;
      options?.onReady?.(null);
    },
  });
}

export * from './batteries.ts';
export * from './browser-history.ts';
export * from './turn-injection.ts';
