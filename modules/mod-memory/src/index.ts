import { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import type { JudgmentPort } from '@goodvibes/judgment';
import { redactLocalText } from '@goodvibes/redaction';
import {
  CODE_VECTOR_DIMS,
  HASHED_EMBEDDING_PROVIDER,
  decodeEmbeddingBlob,
  distanceToSimilarity,
  embeddingSpaceKey,
  encodeEmbeddingBlob,
  loadSqliteVecOrFallback,
  topKCosineSearch,
  type EmbeddingProvider,
  type VectorBackend,
} from '@goodvibes/tools-core';
import {
  consolidationSurvivorBattery,
  curatorScoreBattery,
  duplicateAlignmentBattery,
  memoryClassBattery,
  memoryReviewPriorityBattery,
  memorySearchRerankBattery,
} from './batteries.ts';
import {
  MemoryConsolidationScheduler,
  MemoryUsageTracker,
  formatConsolidationReceipt,
} from './scheduler.ts';

export type MemoryClass = 'preference' | 'fact' | 'procedure' | 'project' | 'decision' | 'constraint' | 'incident';
export type MemoryReviewState = 'fresh' | 'reviewed' | 'stale' | 'contradicted';
export type TemporalStatus = 'active' | 'pending' | 'expired';

export interface MemoryRecord {
  readonly id: string;
  readonly scope: 'global' | 'project' | 'session';
  readonly scopeId?: string | undefined;
  readonly title: string;
  readonly content: string;
  readonly tags: readonly string[];
  readonly cls: MemoryClass;
  readonly confidence: number;
  readonly reviewState: MemoryReviewState;
  readonly staleReason?: string | undefined;
  readonly provenance: readonly string[];
  readonly writtenBy?: string | undefined;
  readonly validFrom?: number | undefined;
  readonly validUntil?: number | undefined;
  readonly injectedCount: number;
  readonly assessedCount: number;
  readonly referencedCount: number;
  readonly lastInjectedAt?: number | undefined;
  readonly lastReferencedAt?: number | undefined;
  readonly revision: string;
  readonly updatedAt: number;
}

export interface MemorySearchHit {
  readonly record: MemoryRecord;
  readonly score: number;
  readonly retrievalMode: 'hybrid' | 'lexical' | 'semantic';
  readonly temporalStatus: TemporalStatus;
  readonly vectorSimilarity?: number | undefined;
}

export interface MemoryConsolidationReceipt {
  readonly id: string;
  readonly createdAt: number;
  readonly scope: string;
  readonly scanned: number;
  readonly merged: number;
  readonly archived: number;
  readonly proposalsCreated: number;
}

export interface MemoryConsolidationProposal {
  readonly id: string;
  readonly kind: 'duplicate' | 'contradiction' | 'stale';
  readonly status: 'pending' | 'merged' | 'deleted' | 'kept';
  readonly primaryId: string;
  readonly secondaryId?: string | undefined;
  readonly summary: string;
  readonly createdAt: number;
}

export interface MemoryVectorStats {
  readonly backend: VectorBackend;
  readonly dims: number;
  readonly spaceId: string;
  readonly semanticRetrievalAvailable: boolean;
  readonly totalRecords: number;
  readonly indexedCount: number;
  readonly awaitingReembed: number;
}

interface RawMemoryRow {
  id: string;
  scope: string;
  scope_id: string | null;
  title: string;
  content: string;
  tags_json: string;
  cls: string;
  confidence: number;
  review_state: string;
  stale_reason: string | null;
  provenance_json: string;
  written_by: string | null;
  valid_from: number | null;
  valid_until: number | null;
  injected_count: number;
  assessed_count: number;
  referenced_count: number;
  last_injected_at: number | null;
  last_referenced_at: number | null;
  revision: string;
  updated_at: number;
}

export function getTemporalStatus(
  record: Pick<MemoryRecord, 'validFrom' | 'validUntil'>,
  now = Date.now(),
): TemporalStatus {
  if (record.validFrom !== undefined && now < record.validFrom) return 'pending';
  if (record.validUntil !== undefined && now > record.validUntil) return 'expired';
  return 'active';
}

export function isMemoryTemporallyActive(
  record: Pick<MemoryRecord, 'validFrom' | 'validUntil'>,
  now = Date.now(),
): boolean {
  return getTemporalStatus(record, now) === 'active';
}

function computeContentRevision(title: string, content: string, tags: readonly string[]): string {
  return createHash('sha256')
    .update(`${title}\0${content}\0${tags.join(',')}`)
    .digest('hex')
    .slice(0, 16);
}

function rowToMemoryRecord(r: RawMemoryRow): MemoryRecord {
  let tags: string[] = [];
  try { tags = JSON.parse(r.tags_json) as string[]; } catch { tags = []; }
  let provenance: string[] = [];
  try { provenance = JSON.parse(r.provenance_json || '[]') as string[]; } catch { provenance = []; }
  return {
    id: r.id,
    scope: r.scope as MemoryRecord['scope'],
    ...(r.scope_id ? { scopeId: r.scope_id } : {}),
    title: r.title,
    content: r.content,
    tags,
    cls: (r.cls || 'fact') as MemoryClass,
    confidence: Number.isFinite(r.confidence) ? r.confidence : 80,
    reviewState: (r.review_state || 'fresh') as MemoryReviewState,
    ...(r.stale_reason ? { staleReason: r.stale_reason } : {}),
    provenance,
    ...(r.written_by ? { writtenBy: r.written_by } : {}),
    ...(r.valid_from !== null && r.valid_from !== undefined ? { validFrom: r.valid_from } : {}),
    ...(r.valid_until !== null && r.valid_until !== undefined ? { validUntil: r.valid_until } : {}),
    injectedCount: r.injected_count ?? 0,
    assessedCount: r.assessed_count ?? 0,
    referencedCount: r.referenced_count ?? 0,
    ...(r.last_injected_at !== null && r.last_injected_at !== undefined ? { lastInjectedAt: r.last_injected_at } : {}),
    ...(r.last_referenced_at !== null && r.last_referenced_at !== undefined ? { lastReferencedAt: r.last_referenced_at } : {}),
    revision: r.revision || computeContentRevision(r.title, r.content, tags),
    updatedAt: r.updated_at,
  };
}

export class MemoryStore {
  private readonly backend: VectorBackend;
  private vec0Available = false;
  private provider: EmbeddingProvider;

  constructor(
    private readonly db: Database,
    options?: { readonly embeddingProvider?: EmbeddingProvider | undefined },
  ) {
    this.provider = options?.embeddingProvider ?? HASHED_EMBEDDING_PROVIDER;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mod_memories (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        scope_id TEXT,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        tags_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mod_memory_consolidation_runs (
        id TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        scope TEXT NOT NULL,
        scanned INTEGER NOT NULL,
        merged INTEGER NOT NULL,
        archived INTEGER NOT NULL,
        proposals_created INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mod_memory_consolidation_proposals (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        primary_id TEXT NOT NULL,
        secondary_id TEXT,
        summary TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mod_memory_vectors (
        record_id TEXT PRIMARY KEY REFERENCES mod_memories(id) ON DELETE CASCADE,
        embedding BLOB NOT NULL,
        space_id TEXT NOT NULL,
        source_revision TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mod_memory_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS mod_memories_fts USING fts5(
        title,
        content,
        tags_json,
        content='mod_memories',
        content_rowid='rowid'
      );
      CREATE TRIGGER IF NOT EXISTS mod_memories_ai AFTER INSERT ON mod_memories BEGIN
        INSERT INTO mod_memories_fts(rowid, title, content, tags_json) VALUES (new.rowid, new.title, new.content, new.tags_json);
      END;
      CREATE TRIGGER IF NOT EXISTS mod_memories_ad AFTER DELETE ON mod_memories BEGIN
        INSERT INTO mod_memories_fts(mod_memories_fts, rowid, title, content, tags_json) VALUES ('delete', old.rowid, old.title, old.content, old.tags_json);
      END;
      CREATE TRIGGER IF NOT EXISTS mod_memories_au AFTER UPDATE ON mod_memories BEGIN
        INSERT INTO mod_memories_fts(mod_memories_fts, rowid, title, content, tags_json) VALUES ('delete', old.rowid, old.title, old.content, old.tags_json);
        INSERT INTO mod_memories_fts(rowid, title, content, tags_json) VALUES (new.rowid, new.title, new.content, new.tags_json);
      END;
    `);
    this.migrateColumns();
    this.db.exec("INSERT INTO mod_memories_fts(mod_memories_fts) VALUES ('rebuild');");
    this.backend = loadSqliteVecOrFallback(this.db);
    const activeSpace = embeddingSpaceKey(this.provider);
    if (this.backend === 'sqlite-vec') {
      try {
        this.db.exec(
          `CREATE VIRTUAL TABLE IF NOT EXISTS mod_memory_vec0 USING vec0(record_id TEXT PRIMARY KEY, embedding float[${CODE_VECTOR_DIMS}])`,
        );
        this.vec0Available = true;
      } catch {
        this.vec0Available = false;
      }
    }
    this.reconcileVectorSpace(activeSpace);
  }

  private reconcileVectorSpace(activeSpace: string): void {
    const prevSpace = this.getMeta('embedding_space');
    const hasForeignVecs = Boolean(
      this.db.query<{ x: number }, [string]>(
        'SELECT 1 AS x FROM mod_memory_vectors WHERE space_id != ? LIMIT 1',
      ).get(activeSpace),
    );
    if ((prevSpace !== undefined && prevSpace !== activeSpace) || hasForeignVecs) {
      this.db.query('DELETE FROM mod_memory_vectors WHERE space_id != ?').run(activeSpace);
      if (this.vec0Available) {
        try {
          this.db.exec('DELETE FROM mod_memory_vec0');
          const activeRows = this.db.query<{ record_id: string; embedding: Uint8Array }, [string]>(
            'SELECT record_id, embedding FROM mod_memory_vectors WHERE space_id = ?',
          ).all(activeSpace);
          for (const row of activeRows) {
            try {
              this.db.query('INSERT INTO mod_memory_vec0 (record_id, embedding) VALUES (?, ?)').run(row.record_id, row.embedding);
            } catch { /* ignore incompatible dim */ }
          }
        } catch { /* ignore */ }
      }
    }
    this.setMeta('embedding_space', activeSpace);
  }

  private migrateColumns(): void {
    const cols = new Set(
      this.db.query<{ name: string }, []>('PRAGMA table_info(mod_memories)').all().map((c) => c.name),
    );
    const migrations: ReadonlyArray<readonly [string, string]> = [
      ['cls', "TEXT NOT NULL DEFAULT 'fact'"],
      ['confidence', 'INTEGER NOT NULL DEFAULT 80'],
      ['review_state', "TEXT NOT NULL DEFAULT 'fresh'"],
      ['stale_reason', 'TEXT'],
      ['provenance_json', "TEXT NOT NULL DEFAULT '[]'"],
      ['written_by', 'TEXT'],
      ['valid_from', 'INTEGER'],
      ['valid_until', 'INTEGER'],
      ['injected_count', 'INTEGER NOT NULL DEFAULT 0'],
      ['assessed_count', 'INTEGER NOT NULL DEFAULT 0'],
      ['referenced_count', 'INTEGER NOT NULL DEFAULT 0'],
      ['last_injected_at', 'INTEGER'],
      ['last_referenced_at', 'INTEGER'],
      ['revision', "TEXT NOT NULL DEFAULT ''"],
    ];
    for (const [col, def] of migrations) {
      if (!cols.has(col)) {
        this.db.exec(`ALTER TABLE mod_memories ADD COLUMN ${col} ${def}`);
      }
    }
  }

  getMeta(key: string): string | undefined {
    return this.db.query<{ value: string }, [string]>('SELECT value FROM mod_memory_meta WHERE key = ?').get(key)?.value;
  }

  setMeta(key: string, value: string): void {
    this.db.query(
      'INSERT INTO mod_memory_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    ).run(key, value);
  }

  setEmbeddingProvider(provider: EmbeddingProvider): void {
    const nextSpace = embeddingSpaceKey(provider);
    this.provider = provider;
    this.reconcileVectorSpace(nextSpace);
  }

  getEmbeddingProvider(): EmbeddingProvider {
    return this.provider;
  }

  save(input: {
    readonly id?: string | undefined;
    readonly scope?: 'global' | 'project' | 'session' | undefined;
    readonly scopeId?: string | undefined;
    readonly title: string;
    readonly content: string;
    readonly tags?: readonly string[] | undefined;
    readonly cls?: MemoryClass | undefined;
    readonly confidence?: number | undefined;
    readonly reviewState?: MemoryReviewState | undefined;
    readonly staleReason?: string | undefined;
    readonly provenance?: readonly string[] | undefined;
    readonly writtenBy?: string | undefined;
    readonly validFrom?: number | undefined;
    readonly validUntil?: number | undefined;
  }): MemoryRecord {
    const id = input.id?.trim() || `mem_${randomUUID().slice(0, 10)}`;
    const scope = input.scope ?? 'global';
    const safeScopeId = input.scopeId !== undefined ? redactLocalText(input.scopeId.trim()) : undefined;
    const safeTitle = redactLocalText(input.title.trim());
    const safeContent = redactLocalText(input.content.trim());
    if (!safeTitle || !safeContent) {
      throw new Error('Memory title and content cannot be empty');
    }
    const tags = [...new Set((input.tags ?? []).map((t) => redactLocalText(t.trim()).toLowerCase()).filter(Boolean))];
    const cls: MemoryClass = input.cls ?? 'fact';
    const confidence = Math.max(0, Math.min(100, Math.round(input.confidence ?? 80)));
    const reviewState: MemoryReviewState = input.reviewState ?? 'fresh';
    const staleReason = input.staleReason ? redactLocalText(input.staleReason.trim()) : undefined;
    const provenance = [...new Set((input.provenance ?? []).map((p) => redactLocalText(p.trim())).filter(Boolean))];
    const writtenBy = input.writtenBy ? redactLocalText(input.writtenBy.trim()) : undefined;
    const revision = computeContentRevision(safeTitle, safeContent, tags);
    const updatedAt = Date.now();

    this.db.query(`
      INSERT INTO mod_memories (
        id, scope, scope_id, title, content, tags_json,
        cls, confidence, review_state, stale_reason, provenance_json, written_by,
        valid_from, valid_until, revision, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        scope = excluded.scope,
        scope_id = excluded.scope_id,
        title = excluded.title,
        content = excluded.content,
        tags_json = excluded.tags_json,
        cls = excluded.cls,
        confidence = excluded.confidence,
        review_state = excluded.review_state,
        stale_reason = excluded.stale_reason,
        provenance_json = excluded.provenance_json,
        written_by = excluded.written_by,
        valid_from = excluded.valid_from,
        valid_until = excluded.valid_until,
        revision = excluded.revision,
        updated_at = excluded.updated_at
    `).run(
      id,
      scope,
      safeScopeId ?? null,
      safeTitle,
      safeContent,
      JSON.stringify(tags),
      cls,
      confidence,
      reviewState,
      staleReason ?? null,
      JSON.stringify(provenance),
      writtenBy ?? null,
      input.validFrom ?? null,
      input.validUntil ?? null,
      revision,
      updatedAt,
    );

    const record = this.get(id)!;
    return record;
  }

  async indexRecords(records: readonly MemoryRecord[]): Promise<number> {
    if (records.length === 0) return 0;
    const spaceId = embeddingSpaceKey(this.provider);
    const texts = records.map((r) => `${r.title}\n${r.content}\n${r.tags.join(' ')}`);
    const vectors = await this.provider.embedBatch(texts);
    const now = Date.now();
    const tx = this.db.transaction(() => {
      for (let i = 0; i < records.length; i += 1) {
        const rec = records[i]!;
        const vec = vectors[i];
        if (!vec) continue;
        const blob = encodeEmbeddingBlob(vec, CODE_VECTOR_DIMS);
        this.db.query(`
          INSERT INTO mod_memory_vectors (record_id, embedding, space_id, source_revision, updated_at)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(record_id) DO UPDATE SET
            embedding = excluded.embedding,
            space_id = excluded.space_id,
            source_revision = excluded.source_revision,
            updated_at = excluded.updated_at
        `).run(rec.id, blob, spaceId, rec.revision, now);
        if (this.vec0Available) {
          try {
            this.db.query('DELETE FROM mod_memory_vec0 WHERE record_id = ?').run(rec.id);
            this.db.query('INSERT INTO mod_memory_vec0 (record_id, embedding) VALUES (?, ?)').run(rec.id, blob);
          } catch {
            // Keep pure-ts-cosine table authoritative
          }
        }
      }
    });
    tx();
    return records.length;
  }

  async reindexStale(limit = 500): Promise<{ readonly indexed: number; readonly spaceId: string }> {
    const spaceId = embeddingSpaceKey(this.provider);
    const rows = this.db.query<RawMemoryRow, [string, number]>(`
      SELECT m.*
      FROM mod_memories m
      LEFT JOIN mod_memory_vectors v ON v.record_id = m.id
      WHERE v.record_id IS NULL OR v.space_id != ? OR v.source_revision != m.revision
      ORDER BY m.updated_at DESC
      LIMIT ?
    `).all(spaceId, limit);
    const records = rows.map(rowToMemoryRecord);
    const indexed = await this.indexRecords(records);
    return { indexed, spaceId };
  }

  vectorStats(): MemoryVectorStats {
    const spaceId = embeddingSpaceKey(this.provider);
    const total = this.db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM mod_memories').get()?.c ?? 0;
    const indexed = this.db.query<{ c: number }, [string]>(
      'SELECT COUNT(*) AS c FROM mod_memory_vectors v JOIN mod_memories m ON m.id = v.record_id WHERE v.space_id = ? AND v.source_revision = m.revision',
    ).get(spaceId)?.c ?? 0;
    return {
      backend: this.vec0Available ? 'sqlite-vec' : 'pure-ts-cosine',
      dims: CODE_VECTOR_DIMS,
      spaceId,
      semanticRetrievalAvailable: this.provider.semanticRetrievalAvailable,
      totalRecords: total,
      indexedCount: indexed,
      awaitingReembed: Math.max(0, total - indexed),
    };
  }

  list(scope?: 'global' | 'project' | 'session', scopeId?: string, limit = 500): MemoryRecord[] {
    const rows = this.db.query<RawMemoryRow, [string | null, string | null, string | null, string | null, number]>(
      'SELECT * FROM mod_memories WHERE (? IS NULL OR scope = ?) AND (? IS NULL OR scope_id = ?) ORDER BY updated_at DESC LIMIT ?',
    ).all(scope ?? null, scope ?? null, scopeId ?? null, scopeId ?? null, limit);
    return rows.map(rowToMemoryRecord);
  }

  search(
    query: string,
    limit = 20,
    filters?: { readonly scope?: 'global' | 'project' | 'session' | undefined; readonly scopeId?: string | undefined },
  ): MemoryRecord[] {
    const terms = query.trim().split(/\s+/).filter(Boolean);
    if (terms.length > 0) {
      const ftsExpr = terms.map((t) => `"${t.replace(/"/g, '""')}"*`).join(' OR ');
      try {
        const rows = this.db.query<
          RawMemoryRow,
          [string, string | null, string | null, string | null, string | null, number]
        >(`
          SELECT m.*
          FROM mod_memories_fts f
          JOIN mod_memories m ON m.rowid = f.rowid
          WHERE mod_memories_fts MATCH ?
            AND (? IS NULL OR m.scope = ?)
            AND (? IS NULL OR m.scope_id = ?)
          ORDER BY bm25(mod_memories_fts), m.updated_at DESC
          LIMIT ?
        `).all(ftsExpr, filters?.scope ?? null, filters?.scope ?? null, filters?.scopeId ?? null, filters?.scopeId ?? null, limit);
        if (rows.length > 0) {
          return rows.map(rowToMemoryRecord);
        }
      } catch {
        // Fall back to substring scan on malformed FTS syntax
      }
    }
    const lowerTerms = terms.map((t) => t.toLowerCase());
    const all = this.list(filters?.scope, filters?.scopeId, 1000);
    if (lowerTerms.length === 0) return all.slice(0, limit);
    return all
      .map((item) => {
        const hay = `${item.title} ${item.content} ${item.tags.join(' ')}`.toLowerCase();
        const score = lowerTerms.reduce((acc, t) => acc + (hay.includes(t) ? 1 : 0), 0);
        return { item, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || b.item.updatedAt - a.item.updatedAt)
      .slice(0, limit)
      .map((x) => x.item);
  }

  async hybridSearch(
    query: string,
    opts?: {
      readonly limit?: number | undefined;
      readonly scope?: 'global' | 'project' | 'session' | undefined;
      readonly scopeId?: string | undefined;
      readonly mode?: 'hybrid' | 'lexical' | 'semantic' | undefined;
      readonly includeExpired?: boolean | undefined;
      readonly now?: number | undefined;
      readonly judgmentPort?: JudgmentPort | undefined;
    },
  ): Promise<MemorySearchHit[]> {
    const limit = Math.max(1, Math.min(100, opts?.limit ?? 20));
    const mode = opts?.mode ?? 'hybrid';
    const now = opts?.now ?? Date.now();
    const trimmed = query.trim();

    if (trimmed.length > 0 && mode !== 'lexical') {
      await this.reindexStale(250);
    }

    const lexicalRecords = mode !== 'semantic'
      ? this.search(trimmed, limit * 2, { scope: opts?.scope, scopeId: opts?.scopeId })
      : [];
    const lexicalRank = new Map<string, number>();
    lexicalRecords.forEach((rec, idx) => {
      lexicalRank.set(rec.id, 1 / (1 + idx));
    });

    const vectorScoreById = new Map<string, number>();
    if (trimmed.length > 0 && mode !== 'lexical') {
      const [qVec] = await this.provider.embedBatch([trimmed]);
      if (qVec) {
        const spaceId = embeddingSpaceKey(this.provider);
        const vecRows = this.db.query<
          { record_id: string; embedding: Uint8Array; scope: string; scope_id: string | null },
          [string, string | null, string | null, string | null, string | null]
        >(`
          SELECT v.record_id, v.embedding, m.scope, m.scope_id
          FROM mod_memory_vectors v
          JOIN mod_memories m ON m.id = v.record_id
          WHERE v.space_id = ?
            AND (? IS NULL OR m.scope = ?)
            AND (? IS NULL OR m.scope_id = ?)
        `).all(spaceId, opts?.scope ?? null, opts?.scope ?? null, opts?.scopeId ?? null, opts?.scopeId ?? null);

        if (this.vec0Available && !opts?.scope && !opts?.scopeId) {
          try {
            const qBlob = encodeEmbeddingBlob(qVec, CODE_VECTOR_DIMS);
            const knn = this.db.query<{ record_id: string; distance: number }, [Uint8Array, number]>(
              'SELECT record_id, distance FROM mod_memory_vec0 WHERE embedding MATCH ? AND k = ?',
            ).all(qBlob, limit * 2);
            for (const row of knn) {
              vectorScoreById.set(row.record_id, distanceToSimilarity(row.distance));
            }
          } catch {
            // Fall through to pure-ts cosine
          }
        }
        if (vectorScoreById.size === 0 && vecRows.length > 0) {
          const entries = vecRows.map((r, idx) => ({ rowid: idx, embedding: r.embedding }));
          for (const hit of topKCosineSearch(qVec, entries, limit * 2)) {
            const recId = vecRows[hit.rowid]?.record_id;
            if (recId && hit.similarity > 0.05) vectorScoreById.set(recId, hit.similarity);
          }
        }
      }
    }

    const candidateIds = new Set<string>([...lexicalRank.keys(), ...vectorScoreById.keys()]);
    const hits: MemorySearchHit[] = [];
    for (const id of candidateIds) {
      const rec = this.get(id);
      if (!rec) continue;
      const temporalStatus = getTemporalStatus(rec, now);
      if (!opts?.includeExpired && temporalStatus !== 'active') continue;
      const lex = lexicalRank.get(id) ?? 0;
      const vec = vectorScoreById.get(id) ?? 0;
      const recencyBoost = Math.max(0, 1 - (now - rec.updatedAt) / (180 * 86_400_000)) * 0.1;
      const confidenceFactor = 0.5 + (rec.confidence / 200);
      const stalePenalty = rec.reviewState === 'stale' ? 0.8 : rec.reviewState === 'contradicted' ? 0.4 : 1;
      const combined = (lex * 0.55 + vec * 0.45 + recencyBoost) * confidenceFactor * stalePenalty;
      const retrievalMode: 'hybrid' | 'lexical' | 'semantic' =
        lex > 0 && vec > 0
          ? 'hybrid'
          : vec > 0 && this.provider.semanticRetrievalAvailable
            ? 'semantic'
            : 'lexical';
      hits.push({
        record: rec,
        score: combined,
        retrievalMode,
        temporalStatus,
        ...(vec > 0 ? { vectorSimilarity: vec } : {}),
      });
    }

    hits.sort((a, b) => b.score - a.score || b.record.updatedAt - a.record.updatedAt);
    const shortlisted = hits.slice(0, Math.max(limit, 12));

    if (opts?.judgmentPort && trimmed.length > 0 && shortlisted.length > 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error('Memory rerank timed out')), 8_000);
      (timer as unknown as { unref?: () => void }).unref?.();
      try {
        const reranked = await memorySearchRerankBattery.rerank(
          opts.judgmentPort,
          trimmed,
          shortlisted.slice(0, 10).map((h) => ({
            id: h.record.id,
            content: `${h.record.title}: ${h.record.content.slice(0, 400)}`,
          })),
          { site: 'mod-memory.hybrid-search', signal: controller.signal },
        );
        const byId = new Map(shortlisted.map((h) => [h.record.id, h]));
        const reordered: MemorySearchHit[] = [];
        for (const r of reranked.ranked) {
          const hit = byId.get(r.id);
          if (hit) {
            reordered.push({ ...hit, score: r.probability });
            byId.delete(r.id);
          }
        }
        for (const rem of byId.values()) reordered.push(rem);
        return reordered.slice(0, limit);
      } catch {
        // Fall back to hybrid score ordering
      } finally {
        clearTimeout(timer);
      }
    }

    return shortlisted.slice(0, limit);
  }

  get(id: string): MemoryRecord | undefined {
    const r = this.db.query<RawMemoryRow, [string]>('SELECT * FROM mod_memories WHERE id = ?').get(id);
    return r ? rowToMemoryRecord(r) : undefined;
  }

  delete(id: string): boolean {
    if (this.vec0Available) {
      try { this.db.query('DELETE FROM mod_memory_vec0 WHERE record_id = ?').run(id); } catch { /* ignore */ }
    }
    const tx = this.db.transaction(() => {
      this.db.query('DELETE FROM mod_memory_vectors WHERE record_id = ?').run(id);
      return this.db.query('DELETE FROM mod_memories WHERE id = ?').run(id).changes > 0;
    });
    return tx();
  }

  recordInjected(ids: readonly string[], now = Date.now()): void {
    if (ids.length === 0) return;
    const tx = this.db.transaction(() => {
      for (const id of ids) {
        this.db.query(
          'UPDATE mod_memories SET injected_count = injected_count + 1, last_injected_at = ? WHERE id = ?',
        ).run(now, id);
      }
    });
    tx();
  }

  recordUsageOutcome(assessedIds: readonly string[], referencedIds: readonly string[], now = Date.now()): void {
    const refSet = new Set(referencedIds);
    const tx = this.db.transaction(() => {
      for (const id of assessedIds) {
        if (refSet.has(id)) {
          this.db.query(
            'UPDATE mod_memories SET assessed_count = assessed_count + 1, referenced_count = referenced_count + 1, last_referenced_at = ? WHERE id = ?',
          ).run(now, id);
        } else {
          this.db.query(
            'UPDATE mod_memories SET assessed_count = assessed_count + 1 WHERE id = ?',
          ).run(id);
        }
      }
    });
    tx();
  }

  usageStats(): {
    readonly total: number;
    readonly active: number;
    readonly expired: number;
    readonly stale: number;
    readonly contradicted: number;
    readonly totalInjected: number;
    readonly totalAssessed: number;
    readonly totalReferenced: number;
  } {
    const all = this.list(undefined, undefined, 2000);
    const now = Date.now();
    let active = 0;
    let expired = 0;
    let stale = 0;
    let contradicted = 0;
    let totalInjected = 0;
    let totalAssessed = 0;
    let totalReferenced = 0;
    for (const rec of all) {
      const ts = getTemporalStatus(rec, now);
      if (ts === 'active') active += 1;
      else if (ts === 'expired') expired += 1;
      if (rec.reviewState === 'stale') stale += 1;
      if (rec.reviewState === 'contradicted') contradicted += 1;
      totalInjected += rec.injectedCount;
      totalAssessed += rec.assessedCount;
      totalReferenced += rec.referencedCount;
    }
    return {
      total: all.length,
      active,
      expired,
      stale,
      contradicted,
      totalInjected,
      totalAssessed,
      totalReferenced,
    };
  }

  async reviewQueue(opts?: { readonly limit?: number | undefined; readonly judgmentPort?: JudgmentPort | undefined }): Promise<MemoryRecord[]> {
    const limit = Math.max(1, Math.min(100, opts?.limit ?? 20));
    const all = this.list(undefined, undefined, 500);
    const candidates = all.filter(
      (r) => r.reviewState === 'contradicted' || r.reviewState === 'stale' || r.confidence < 70 || r.writtenBy !== undefined,
    );
    if (!opts?.judgmentPort || candidates.length <= 1) {
      return candidates
        .sort((a, b) => {
          const rank = (s: MemoryReviewState): number => (s === 'contradicted' ? 3 : s === 'stale' ? 2 : s === 'fresh' ? 1 : 0);
          return rank(b.reviewState) - rank(a.reviewState) || a.confidence - b.confidence;
        })
        .slice(0, limit);
    }
    const scored: Array<{ rec: MemoryRecord; priority: number }> = [];
    for (const rec of candidates.slice(0, 16)) {
      try {
        const run = await memoryReviewPriorityBattery.run(
          opts.judgmentPort,
          { record: { title: rec.title, content: rec.content.slice(0, 300), reviewState: rec.reviewState, confidence: rec.confidence } },
          { site: 'mod-memory.review-queue' },
        );
        scored.push({ rec, priority: run.readings.needs_review.probability });
      } catch {
        scored.push({ rec, priority: rec.reviewState === 'contradicted' ? 0.9 : 0.5 });
      }
    }
    return scored.sort((a, b) => b.priority - a.priority).slice(0, limit).map((s) => s.rec);
  }

  consolidate(opts?: { readonly scope?: 'global' | 'project' | 'session' | undefined; readonly dryRun?: boolean | undefined; readonly now?: number | undefined }): {
    readonly receipt: MemoryConsolidationReceipt;
    readonly proposals: readonly MemoryConsolidationProposal[];
  } {
    const items = this.list(opts?.scope, undefined, 1000);
    const now = opts?.now ?? Date.now();
    const staleThresholdMs = 90 * 24 * 60 * 60 * 1000;
    const byTitle = new Map<string, MemoryRecord[]>();
    for (const item of items) {
      const k = `${item.scope}::${item.scopeId ?? ''}::${item.title.trim().toLowerCase()}`;
      const bucket = byTitle.get(k) ?? [];
      bucket.push(item);
      byTitle.set(k, bucket);
    }

    const proposals: MemoryConsolidationProposal[] = [];
    let markedStale = 0;

    const seenPairs = new Set<string>();
    for (const bucket of byTitle.values()) {
      if (bucket.length < 2) continue;
      const [primary, ...rest] = bucket;
      for (const dup of rest) {
        const pairKey = [primary!.id, dup.id].sort().join('::');
        seenPairs.add(pairKey);
        const isExact = primary!.content.trim().toLowerCase() === dup.content.trim().toLowerCase();
        proposals.push({
          id: `prop_${randomUUID().slice(0, 10)}`,
          kind: isExact ? 'duplicate' : 'contradiction',
          status: 'pending',
          primaryId: primary!.id,
          secondaryId: dup.id,
          summary: isExact
            ? `Exact duplicate of "${primary!.title}" (${primary!.id} vs ${dup.id})`
            : `Divergent entries sharing title "${primary!.title}" (${primary!.id} vs ${dup.id})`,
          createdAt: now,
        });
      }
    }

    // Also catch exact identical content under different titles in the same scope + scopeId
    const byContent = new Map<string, MemoryRecord[]>();
    for (const item of items) {
      const normalized = item.content.trim().toLowerCase();
      if (normalized.length < 12) continue;
      const k = `${item.scope}::${item.scopeId ?? ''}::${normalized}`;
      const bucket = byContent.get(k) ?? [];
      bucket.push(item);
      byContent.set(k, bucket);
    }
    for (const bucket of byContent.values()) {
      if (bucket.length < 2) continue;
      const [primary, ...rest] = bucket;
      for (const dup of rest) {
        const pairKey = [primary!.id, dup.id].sort().join('::');
        if (seenPairs.has(pairKey)) continue;
        seenPairs.add(pairKey);
        proposals.push({
          id: `prop_${randomUUID().slice(0, 10)}`,
          kind: 'duplicate',
          status: 'pending',
          primaryId: primary!.id,
          secondaryId: dup.id,
          summary: `Exact duplicate content across "${primary!.title}" and "${dup.title}" (${primary!.id} vs ${dup.id})`,
          createdAt: now,
        });
      }
    }

    for (const item of items) {
      // Never auto-delete; mark stale on >90d inactivity OR assessed >= 5 times with 0 references
      const ageStale = now - item.updatedAt > staleThresholdMs;
      const unusedDecay = item.assessedCount >= 5 && item.referencedCount === 0;
      if (ageStale || unusedDecay) {
        if (!opts?.dryRun && item.reviewState !== 'stale') {
          this.db.query("UPDATE mod_memories SET review_state = 'stale', stale_reason = ? WHERE id = ?")
            .run(unusedDecay ? 'Never referenced across 5+ assessed turns' : 'Inactive >90 days', item.id);
          markedStale += 1;
        }
        proposals.push({
          id: `prop_${randomUUID().slice(0, 10)}`,
          kind: 'stale',
          status: 'pending',
          primaryId: item.id,
          summary: unusedDecay
            ? `Unreferenced memory "${item.title}" (0/${item.assessedCount} assessed turns)`
            : `Stale memory "${item.title}" (>90 days since last update)`,
          createdAt: now,
        });
      }
    }

    const receipt: MemoryConsolidationReceipt = {
      id: `cons_${randomUUID().slice(0, 10)}`,
      createdAt: now,
      scope: opts?.scope ?? 'all',
      scanned: items.length,
      merged: 0,
      archived: markedStale,
      proposalsCreated: proposals.length,
    };

    return this.persistConsolidation(receipt, proposals, opts?.dryRun);
  }

  /**
   * Async consolidation combining deterministic checks, semantic near-duplicate vector pairs,
   * and System One `duplicateAlignmentBattery` + `consolidationSurvivorBattery`.
   */
  async consolidateAsync(opts?: {
    readonly scope?: 'global' | 'project' | 'session' | undefined;
    readonly dryRun?: boolean | undefined;
    readonly judgmentPort?: JudgmentPort | undefined;
    readonly now?: number | undefined;
  }): Promise<{
    readonly receipt: MemoryConsolidationReceipt;
    readonly proposals: readonly MemoryConsolidationProposal[];
  }> {
    const base = this.consolidate({ scope: opts?.scope, dryRun: true, now: opts?.now });
    const now = opts?.now ?? Date.now();
    const proposals: MemoryConsolidationProposal[] = [...base.proposals];
    let merged = 0;

    if (opts?.judgmentPort) {
      const items = this.list(opts.scope, undefined, 200);
      await this.reindexStale(200);
      const checkedPairs = new Set<string>(
        proposals.filter((p) => p.secondaryId).map((p) => [p.primaryId, p.secondaryId!].sort().join('::')),
      );
      const spaceId = embeddingSpaceKey(this.provider);
      const vecRows = this.db.query<{ record_id: string; embedding: Uint8Array }, [string]>(
        'SELECT record_id, embedding FROM mod_memory_vectors WHERE space_id = ?',
      ).all(spaceId);
      const vecEntries = vecRows.map((r, idx) => ({ rowid: idx, embedding: r.embedding }));
      const byId = new Map(items.map((i) => [i.id, i]));
      const vecById = new Map(vecRows.map((r) => [r.record_id, Array.from(decodeEmbeddingBlob(r.embedding))]));

      for (const item of items.slice(0, 40)) {
        const vec = vecById.get(item.id);
        if (!vec) continue;
        const neighbors = topKCosineSearch(vec, vecEntries, 4)
          .map((n) => ({ id: vecRows[n.rowid]?.record_id ?? '', similarity: n.similarity }))
          .filter((n) => n.id && n.id !== item.id && n.similarity >= 0.72);
        for (const nb of neighbors) {
          const pairKey = [item.id, nb.id].sort().join('::');
          if (checkedPairs.has(pairKey)) continue;
          checkedPairs.add(pairKey);
          const other = byId.get(nb.id);
          if (!other || other.scope !== item.scope || (other.scopeId ?? '') !== (item.scopeId ?? '')) continue;
          try {
            const dupRun = await duplicateAlignmentBattery.run(
              opts.judgmentPort,
              { existing: `${item.title}: ${item.content}`, candidate: `${other.title}: ${other.content}` },
              { site: 'mod-memory.consolidate' },
            );
            if (dupRun.readings.same_fact.outcome === 'act' && dupRun.readings.same_fact.verdict === 'yes') {
              const surv = await consolidationSurvivorBattery.run(
                opts.judgmentPort,
                {
                  a: { text: `${item.title}: ${item.content}`, updatedAt: item.updatedAt },
                  b: { text: `${other.title}: ${other.content}`, updatedAt: other.updatedAt },
                },
                { site: 'mod-memory.consolidate' },
              );
              const choice = surv.readings.survivor.choice;
              if (choice !== 'keep_both') {
                proposals.push({
                  id: `prop_${randomUUID().slice(0, 10)}`,
                  kind: 'duplicate',
                  status: 'pending',
                  primaryId: choice === 'keep_b' ? other.id : item.id,
                  secondaryId: choice === 'keep_b' ? item.id : other.id,
                  summary: `Semantic overlap (${choice}): "${item.title}" vs "${other.title}"`,
                  createdAt: now,
                });
              }
            }
          } catch {
            // Skip failed judgment call safely
          }
        }
      }
    }

    // Apply stale decay marks when not dryRun
    let markedStale = base.receipt.archived;
    if (!opts?.dryRun) {
      const items = this.list(opts?.scope, undefined, 1000);
      const staleThresholdMs = 90 * 24 * 60 * 60 * 1000;
      for (const item of items) {
        const ageStale = now - item.updatedAt > staleThresholdMs;
        const unusedDecay = item.assessedCount >= 5 && item.referencedCount === 0;
        if ((ageStale || unusedDecay) && item.reviewState !== 'stale') {
          this.db.query("UPDATE mod_memories SET review_state = 'stale', stale_reason = ? WHERE id = ?")
            .run(unusedDecay ? 'Never referenced across 5+ assessed turns' : 'Inactive >90 days', item.id);
          markedStale += 1;
        }
      }
    }

    const receipt: MemoryConsolidationReceipt = {
      ...base.receipt,
      merged,
      archived: markedStale,
      proposalsCreated: proposals.length,
    };
    return this.persistConsolidation(receipt, proposals, opts?.dryRun);
  }

  private persistConsolidation(
    receipt: MemoryConsolidationReceipt,
    proposals: readonly MemoryConsolidationProposal[],
    dryRun?: boolean,
  ): {
    readonly receipt: MemoryConsolidationReceipt;
    readonly proposals: readonly MemoryConsolidationProposal[];
  } {
    if (!dryRun) {
      const existingPending = this.db.query<
        { kind: string; primary_id: string; secondary_id: string | null },
        []
      >("SELECT kind, primary_id, secondary_id FROM mod_memory_consolidation_proposals WHERE status = 'pending'").all();
      const pendingKeys = new Set(
        existingPending.map((r) => `${r.kind}::${r.primary_id}::${r.secondary_id ?? ''}`),
      );
      const freshProposals = proposals.filter((p) => {
        const key = `${p.kind}::${p.primaryId}::${p.secondaryId ?? ''}`;
        if (pendingKeys.has(key)) return false;
        pendingKeys.add(key);
        return true;
      });
      const persistedReceipt: MemoryConsolidationReceipt = {
        ...receipt,
        proposalsCreated: freshProposals.length,
      };
      this.db.query(
        'INSERT INTO mod_memory_consolidation_runs (id, created_at, scope, scanned, merged, archived, proposals_created) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).run(
        persistedReceipt.id,
        persistedReceipt.createdAt,
        persistedReceipt.scope,
        persistedReceipt.scanned,
        persistedReceipt.merged,
        persistedReceipt.archived,
        persistedReceipt.proposalsCreated,
      );
      for (const p of freshProposals) {
        this.db.query(
          'INSERT INTO mod_memory_consolidation_proposals (id, kind, status, primary_id, secondary_id, summary, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        ).run(p.id, p.kind, p.status, p.primaryId, p.secondaryId ?? null, p.summary, p.createdAt);
      }
      return { receipt: persistedReceipt, proposals: freshProposals };
    }
    return { receipt, proposals };
  }

  listConsolidationReceipts(limit = 20): {
    readonly receipts: readonly MemoryConsolidationReceipt[];
    readonly pendingProposals: readonly MemoryConsolidationProposal[];
  } {
    const runRows = this.db.query<
      { id: string; created_at: number; scope: string; scanned: number; merged: number; archived: number; proposals_created: number },
      [number]
    >('SELECT * FROM mod_memory_consolidation_runs ORDER BY created_at DESC LIMIT ?').all(limit);
    const propRows = this.db.query<
      { id: string; kind: string; status: string; primary_id: string; secondary_id: string | null; summary: string; created_at: number },
      []
    >("SELECT * FROM mod_memory_consolidation_proposals WHERE status = 'pending' ORDER BY created_at DESC LIMIT 100").all();
    return {
      receipts: runRows.map((r) => ({
        id: r.id,
        createdAt: r.created_at,
        scope: r.scope,
        scanned: r.scanned,
        merged: r.merged,
        archived: r.archived,
        proposalsCreated: r.proposals_created,
      })),
      pendingProposals: propRows.map((p) => ({
        id: p.id,
        kind: p.kind as MemoryConsolidationProposal['kind'],
        status: p.status as MemoryConsolidationProposal['status'],
        primaryId: p.primary_id,
        ...(p.secondary_id ? { secondaryId: p.secondary_id } : {}),
        summary: p.summary,
        createdAt: p.created_at,
      })),
    };
  }

  decideProposal(proposalId: string, action: 'merge' | 'delete' | 'keep'): { readonly ok: boolean; readonly status: string } {
    const prop = this.db.query<
      { id: string; primary_id: string; secondary_id: string | null; status: string },
      [string]
    >('SELECT id, primary_id, secondary_id, status FROM mod_memory_consolidation_proposals WHERE id = ?').get(proposalId);
    if (!prop) throw new Error(`Consolidation proposal not found: ${proposalId}`);
    if (prop.status !== 'pending') {
      throw new Error(`Consolidation proposal "${proposalId}" is already ${prop.status}`);
    }
    if (action === 'merge' && prop.secondary_id) {
      const primary = this.get(prop.primary_id);
      const secondary = this.get(prop.secondary_id);
      if (primary && secondary) {
        const mergedContent = primary.content.includes(secondary.content)
          ? primary.content
          : `${primary.content}\n\n${secondary.content}`;
        this.save({
          id: primary.id,
          scope: primary.scope,
          scopeId: primary.scopeId,
          title: primary.title,
          content: mergedContent,
          tags: [...primary.tags, ...secondary.tags],
          cls: primary.cls,
          confidence: Math.max(primary.confidence, secondary.confidence),
          reviewState: 'reviewed',
          provenance: [...primary.provenance, ...secondary.provenance],
        });
        this.delete(secondary.id);
      }
      this.db.query("UPDATE mod_memory_consolidation_proposals SET status = 'merged' WHERE id = ?").run(proposalId);
      this.db.query(
        "UPDATE mod_memory_consolidation_proposals SET status = 'merged' WHERE status = 'pending' AND (primary_id = ? OR secondary_id = ?)",
      ).run(prop.secondary_id, prop.secondary_id);
      return { ok: true, status: 'merged' };
    }
    if (action === 'delete') {
      const deletedId = prop.secondary_id ?? prop.primary_id;
      this.delete(deletedId);
      this.db.query("UPDATE mod_memory_consolidation_proposals SET status = 'deleted' WHERE id = ?").run(proposalId);
      this.db.query(
        "UPDATE mod_memory_consolidation_proposals SET status = 'deleted' WHERE status = 'pending' AND (primary_id = ? OR secondary_id = ?)",
      ).run(deletedId, deletedId);
      return { ok: true, status: 'deleted' };
    }
    this.db.query("UPDATE mod_memory_consolidation_proposals SET status = 'kept' WHERE id = ?").run(proposalId);
    this.db.query("UPDATE mod_memories SET review_state = 'reviewed', stale_reason = NULL WHERE id = ?").run(prop.primary_id);
    return { ok: true, status: 'kept' };
  }
}

export interface MemoryModuleHandle {
  readonly store: MemoryStore;
  readonly usageTracker: MemoryUsageTracker;
  readonly scheduler: MemoryConsolidationScheduler;
}

export function createMemoryModule(
  db: Database,
  options?: {
    readonly judgmentPort?: (() => JudgmentPort | undefined) | undefined;
    readonly isIdle?: (() => boolean) | undefined;
    readonly embeddingProvider?: EmbeddingProvider | undefined;
    readonly onReady?: ((handle: MemoryModuleHandle | null) => void) | undefined;
    readonly onConsolidationReceipt?: ((receipt: MemoryConsolidationReceipt, formatted: string) => void) | undefined;
  },
): GoodVibesModule {
  let store: MemoryStore | null = null;
  let usageTracker: MemoryUsageTracker | null = null;
  let scheduler: MemoryConsolidationScheduler | null = null;

  const getStore = (): MemoryStore => {
    if (!store) store = new MemoryStore(db, { embeddingProvider: options?.embeddingProvider });
    return store;
  };

  return defineModule({
    manifest: {
      id: 'mod-memory',
      name: 'Persistent Memory',
      version: '4.0.0-alpha.1',
      kind: 'tool-pack',
      description: 'Cross-session operator & project memory store with hybrid vector search, temporal validity, usage tracking, and scheduled consolidation',
      capabilities: [
        'memory.save',
        'memory.get',
        'memory.search',
        'memory.list',
        'memory.delete',
        'memory.consolidate',
        'memory.consolidation.receipts',
        'memory.consolidation.decide',
        'memory.vectorStats',
        'memory.reindex',
        'memory.usageStats',
        'memory.reviewQueue',
        'memory.curate',
      ],
    },
    setup(ctx) {
      const s = getStore();
      usageTracker = new MemoryUsageTracker({ store: s, judgmentPort: options?.judgmentPort });
      scheduler = new MemoryConsolidationScheduler({
        store: s,
        judgmentPort: options?.judgmentPort,
        isIdle: options?.isIdle,
        onReceipt: options?.onConsolidationReceipt,
      });
      scheduler.start();
      options?.onReady?.({ store: s, usageTracker, scheduler });

      ctx.registerRpc({
        method: 'memory.save',
        riskClass: 'write',
        description: 'Save or update a durable redacted memory entry and index its vector',
        inputSchema: z.object({
          id: z.string().min(1).optional(),
          scope: z.enum(['global', 'project', 'session']).optional(),
          scopeId: z.string().optional(),
          title: z.string().trim().min(1),
          content: z.string().trim().min(1),
          tags: z.array(z.string()).optional(),
          cls: z.enum(['preference', 'fact', 'procedure', 'project', 'decision', 'constraint', 'incident']).optional(),
          confidence: z.number().int().min(0).max(100).optional(),
          reviewState: z.enum(['fresh', 'reviewed', 'stale', 'contradicted']).optional(),
          provenance: z.array(z.string()).optional(),
          writtenBy: z.string().optional(),
          validFrom: z.number().int().optional(),
          validUntil: z.number().int().optional(),
        }),
        handler: async (p) => {
          const rec = getStore().save(p);
          await getStore().indexRecords([rec]).catch(() => {});
          return rec;
        },
      });
      ctx.registerRpc({
        method: 'memory.search',
        riskClass: 'read',
        description: 'Hybrid FTS5 + vector search over persistent memories with temporal filtering',
        inputSchema: z.object({
          query: z.string(),
          limit: z.number().int().positive().max(100).optional(),
          scope: z.enum(['global', 'project', 'session']).optional(),
          scopeId: z.string().optional(),
          mode: z.enum(['hybrid', 'lexical', 'semantic']).optional(),
          includeExpired: z.boolean().optional(),
        }),
        handler: async (p) => {
          const hits = await getStore().hybridSearch(p.query, {
            limit: p.limit ?? 20,
            scope: p.scope,
            scopeId: p.scopeId,
            mode: p.mode,
            includeExpired: p.includeExpired,
            judgmentPort: options?.judgmentPort?.(),
          });
          return {
            memories: hits.map((h) => h.record),
            hits,
          };
        },
      });
      ctx.registerRpc({
        method: 'memory.list',
        riskClass: 'read',
        description: 'List memories',
        inputSchema: z.object({ scope: z.enum(['global', 'project', 'session']).optional(), scopeId: z.string().optional() }).optional(),
        handler: async (p) => ({ memories: getStore().list(p?.scope, p?.scopeId) }),
      });
      ctx.registerRpc({
        method: 'memory.get',
        riskClass: 'read',
        description: 'Fetch a single memory record by ID',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => ({ record: getStore().get(p.id) }),
      });
      ctx.registerRpc({
        method: 'memory.delete',
        riskClass: 'write',
        description: 'Delete a memory entry',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => ({ deleted: getStore().delete(p.id) }),
      });
      ctx.registerRpc({
        method: 'memory.vectorStats',
        riskClass: 'read',
        description: 'Inspect vector backend, embedding space, and reindex backlog for memories',
        inputSchema: z.object({}).optional(),
        handler: async () => getStore().vectorStats(),
      });
      ctx.registerRpc({
        method: 'memory.reindex',
        riskClass: 'write',
        description: 'Re-embed stale or unindexed memory records',
        inputSchema: z.object({ limit: z.number().int().positive().max(2000).optional() }).optional(),
        handler: async (p) => getStore().reindexStale(p?.limit ?? 500),
      });
      ctx.registerRpc({
        method: 'memory.usageStats',
        riskClass: 'read',
        description: 'Summarize memory temporal status, staleness, and turn-injection usage metrics',
        inputSchema: z.object({}).optional(),
        handler: async () => getStore().usageStats(),
      });
      ctx.registerRpc({
        method: 'memory.reviewQueue',
        riskClass: 'read',
        description: 'List memories prioritized for owner review',
        inputSchema: z.object({ limit: z.number().int().positive().max(100).optional() }).optional(),
        handler: async (p) => ({
          records: await getStore().reviewQueue({ limit: p?.limit ?? 20, judgmentPort: options?.judgmentPort?.() }),
        }),
      });
      ctx.registerRpc({
        method: 'memory.consolidate',
        riskClass: 'write',
        description: 'Run memory consolidation pass and record receipt + review proposals',
        inputSchema: z.object({
          scope: z.enum(['global', 'project', 'session']).optional(),
          dryRun: z.boolean().optional(),
        }).optional(),
        handler: async (p) => {
          const result = await getStore().consolidateAsync({
            scope: p?.scope,
            dryRun: p?.dryRun,
            judgmentPort: options?.judgmentPort?.(),
          });
          return { ...result, summary: formatConsolidationReceipt(result.receipt) };
        },
      });
      ctx.registerRpc({
        method: 'memory.consolidation.receipts',
        riskClass: 'read',
        description: 'List memory consolidation run receipts and pending proposals',
        inputSchema: z.object({ limit: z.number().int().positive().max(100).optional() }).optional(),
        handler: async (p) => getStore().listConsolidationReceipts(p?.limit ?? 20),
      });
      ctx.registerRpc({
        method: 'memory.consolidation.decide',
        riskClass: 'write',
        description: 'Approve merge, delete, or keep for a pending memory consolidation proposal',
        inputSchema: z.object({
          proposalId: z.string().min(1),
          action: z.enum(['merge', 'delete', 'keep']),
        }),
        handler: async (p) => getStore().decideProposal(p.proposalId, p.action),
      });
      ctx.registerRpc({
        method: 'memory.curate',
        riskClass: 'read',
        description: 'Score candidate memory durability, secret safety, and class via System One batteries',
        inputSchema: z.object({ text: z.string().trim().min(1) }),
        handler: async (p) => {
          const safe = redactLocalText(p.text);
          if (safe !== p.text) {
            return { evaluatedBy: 'rule', promote: false, containsSecret: true, kind: 'fact', durability: 0 };
          }
          const port = options?.judgmentPort?.();
          if (!port) {
            return { evaluatedBy: 'classic', promote: safe.length >= 16, containsSecret: false, kind: 'fact', durability: 2 };
          }
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(new Error('Memory curation timed out')), 15_000);
          (timer as unknown as { unref?: () => void }).unref?.();
          try {
            const [scoreRun, classRun] = await Promise.all([
              curatorScoreBattery.run(port, { text: safe }, { site: 'mod-memory.curate', signal: controller.signal }),
              memoryClassBattery.run(port, { text: safe }, { site: 'mod-memory.curate', signal: controller.signal }),
            ]);
            const containsSecret = !(scoreRun.readings.contains_secret.outcome === 'act' && scoreRun.readings.contains_secret.verdict === 'no');
            const durability = scoreRun.readings.durability.level;
            const kind = classRun.readings.kind.choice;
            const promote = !containsSecret && durability >= 2;
            scoreRun.recordAction(promote ? 'memory:promote' : 'memory:drop');
            classRun.recordAction(`memory:class:${kind}`);
            return { evaluatedBy: 'system-one', promote, containsSecret, kind, durability };
          } finally {
            clearTimeout(timer);
          }
        },
      });
      ctx.registerTool?.({
        name: 'memory_save',
        description: 'Save a durable cross-session memory (secrets are automatically redacted).',
        riskClass: 'write',
        inputSchema: z.object({
          title: z.string().min(1),
          content: z.string().min(1),
          scope: z.enum(['global', 'project', 'session']).optional(),
          tags: z.array(z.string()).optional(),
          cls: z.enum(['preference', 'fact', 'procedure', 'project', 'decision', 'constraint', 'incident']).optional(),
        }),
        activityLabel: (i) => `Saving memory "${String((i as { title?: unknown })?.title ?? '')}"`,
        execute: async (input) => {
          const parsed = input as { title: string; content: string; scope?: 'global' | 'project' | 'session'; tags?: string[]; cls?: MemoryClass };
          const saved = getStore().save(parsed);
          await getStore().indexRecords([saved]).catch(() => {});
          return { output: `Saved memory ${saved.id}: ${saved.title}`, detail: saved.id };
        },
      });
      ctx.registerTool?.({
        name: 'memory_search',
        description: 'Search saved cross-session memories using hybrid FTS5 + semantic vectors.',
        riskClass: 'read',
        inputSchema: z.object({ query: z.string(), limit: z.number().int().positive().max(25).optional() }),
        activityLabel: (i) => `Searching memories for "${String((i as { query?: unknown })?.query ?? '')}"`,
        execute: async (input) => {
          const parsed = input as { query: string; limit?: number };
          const hits = await getStore().hybridSearch(parsed.query, { limit: parsed.limit ?? 10 });
          const summary = hits
            .map((h) => `- [${h.record.id} | ${h.record.cls} | ${h.retrievalMode}] ${h.record.title}: ${h.record.content}`)
            .join('\n');
          return { output: summary || 'No matching memories found.', detail: `${hits.length} results` };
        },
      });
    },
    dispose() {
      scheduler?.stop();
      scheduler = null;
      usageTracker = null;
      options?.onReady?.(null);
    },
  });
}

export * from './batteries.ts';
export * from './scheduler.ts';
