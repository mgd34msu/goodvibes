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
  normalizeVector,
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

export function assertNoArrayIterationArgs(fnName: string, extraArgs: readonly unknown[]): void {
  if (extraArgs.length > 0) {
    throw new TypeError(
      `${fnName}() received an unexpected extra argument, it was almost certainly passed directly ` +
        `to Array.prototype.filter/map, which calls it as (element, index, array) and binds the array ` +
        `index to \`now\`, silently defeating the temporal validity check. Wrap it instead: ` +
        `records.filter((r) => ${fnName}(r)).`,
    );
  }
}

export function getTemporalStatus(
  record: Pick<MemoryRecord, 'validFrom' | 'validUntil'>,
  now = Date.now(),
  ...extraArgs: never[]
): TemporalStatus {
  assertNoArrayIterationArgs('getTemporalStatus', extraArgs);
  if (record.validFrom !== undefined && now < record.validFrom) return 'pending';
  if (record.validUntil !== undefined && now >= record.validUntil) return 'expired';
  return 'active';
}

export function isMemoryTemporallyActive(
  record: Pick<MemoryRecord, 'validFrom' | 'validUntil'>,
  now = Date.now(),
  ...extraArgs: never[]
): boolean {
  assertNoArrayIterationArgs('isMemoryTemporallyActive', extraArgs);
  return getTemporalStatus(record, now) === 'active';
}

function computeContentRevision(title: string, content: string, tags: readonly string[]): string {
  return createHash('sha256')
    .update(`${title}\0${content}\0${tags.join(',')}`)
    .digest('hex')
    .slice(0, 16);
}

function canonicalProposalKey(kind: string, primaryId: string, secondaryId: string | null | undefined): string {
  if (secondaryId) {
    return `${kind}::${[primaryId, secondaryId].sort().join('::')}`;
  }
  return `${kind}::${primaryId}::`;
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

function normalizeVisibleSessionId(value: string | null | undefined): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isVisibleToSession(
  record: { readonly scope: string; readonly scopeId?: string | undefined },
  visibleSessionId: string | null | undefined,
): boolean {
  if (visibleSessionId === undefined) return true;
  if (record.scope !== 'session') return true;
  return visibleSessionId !== null && record.scopeId === visibleSessionId;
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
        created_at INTEGER NOT NULL,
        decided_at INTEGER,
        kept_fingerprint TEXT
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
    const spaceChanged = (prevSpace !== undefined && prevSpace !== activeSpace) || hasForeignVecs;
    if (spaceChanged) {
      this.db.query('DELETE FROM mod_memory_vectors WHERE space_id != ?').run(activeSpace);
    }
    if (this.vec0Available) {
      try {
        let needsResync = spaceChanged;
        if (!needsResync) {
          const activeIds = new Set(
            this.db.query<{ record_id: string }, [string]>(
              'SELECT record_id FROM mod_memory_vectors WHERE space_id = ?',
            ).all(activeSpace).map((r) => r.record_id),
          );
          const vec0Rows = this.db.query<{ record_id: string }, []>(
            'SELECT record_id FROM mod_memory_vec0',
          ).all();
          const vec0Ids = new Set(vec0Rows.map((r) => r.record_id));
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
          this.db.exec('DELETE FROM mod_memory_vec0');
          const activeRows = this.db.query<{ record_id: string; embedding: Uint8Array }, [string]>(
            'SELECT record_id, embedding FROM mod_memory_vectors WHERE space_id = ?',
          ).all(activeSpace);
          for (const row of activeRows) {
            try {
              this.db.query('INSERT INTO mod_memory_vec0 (record_id, embedding) VALUES (?, ?)').run(row.record_id, row.embedding);
            } catch { /* ignore incompatible dim */ }
          }
        }
      } catch { /* ignore */ }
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
    const propCols = new Set(
      this.db.query<{ name: string }, []>('PRAGMA table_info(mod_memory_consolidation_proposals)').all().map((c) => c.name),
    );
    const propMigrations: ReadonlyArray<readonly [string, string]> = [
      ['decided_at', 'INTEGER'],
      ['kept_fingerprint', 'TEXT'],
    ];
    for (const [col, def] of propMigrations) {
      if (!propCols.has(col)) {
        this.db.exec(`ALTER TABLE mod_memory_consolidation_proposals ADD COLUMN ${col} ${def}`);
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
    const trimmedScopeId = input.scopeId?.trim();
    const safeScopeId = trimmedScopeId ? (redactLocalText(trimmedScopeId) || undefined) : undefined;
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

  async indexRecords(records: readonly MemoryRecord[], signal?: AbortSignal): Promise<number> {
    if (records.length === 0 || signal?.aborted) return 0;
    const provider = this.provider;
    const spaceId = embeddingSpaceKey(provider);
    const texts = records.map((r) => `${r.title}\n${r.content}\n${r.tags.join(' ')}`);
    const vectors = await provider.embedBatch(texts, signal);
    if (signal?.aborted) return 0;
    const now = Date.now();
    const tx = this.db.transaction(() => {
      if (signal?.aborted || embeddingSpaceKey(this.provider) !== spaceId) return 0;
      let indexed = 0;
      const revStmt = this.db.query<{ revision: string }, [string]>('SELECT revision FROM mod_memories WHERE id = ?');
      for (let i = 0; i < records.length; i += 1) {
        const rec = records[i]!;
        const vec = vectors[i];
        if (!vec) continue;
        // Guard against concurrent deletion or update during async embedBatch (prevents FK violation or stale overwrite)
        const currentRow = revStmt.get(rec.id);
        if (!currentRow || currentRow.revision !== rec.revision) continue;
        const normalized = normalizeVector(vec, CODE_VECTOR_DIMS);
        const blob = encodeEmbeddingBlob(normalized, CODE_VECTOR_DIMS);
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
        indexed += 1;
      }
      return indexed;
    });
    return tx();
  }

  async reindexStale(limit = 500, signal?: AbortSignal): Promise<{ readonly indexed: number; readonly spaceId: string }> {
    const spaceId = embeddingSpaceKey(this.provider);
    if (signal?.aborted) return { indexed: 0, spaceId };
    const rows = this.db.query<RawMemoryRow, [string, number]>(`
      SELECT m.*
      FROM mod_memories m
      LEFT JOIN mod_memory_vectors v ON v.record_id = m.id
      WHERE v.record_id IS NULL OR v.space_id != ? OR v.source_revision != m.revision
      ORDER BY m.updated_at DESC, m.rowid DESC
      LIMIT ?
    `).all(spaceId, limit);
    const records = rows.map(rowToMemoryRecord);
    const indexed = await this.indexRecords(records, signal);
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
      'SELECT * FROM mod_memories WHERE (? IS NULL OR scope = ?) AND (? IS NULL OR scope_id = ?) ORDER BY updated_at DESC, rowid DESC LIMIT ?',
    ).all(scope ?? null, scope ?? null, scopeId ?? null, scopeId ?? null, limit);
    return rows.map(rowToMemoryRecord);
  }

  search(
    query: string,
    limit = 20,
    filters?: {
      readonly scope?: 'global' | 'project' | 'session' | undefined;
      readonly scopeId?: string | undefined;
      readonly visibleSessionId?: string | null | undefined;
    },
  ): MemoryRecord[] {
    const visibleSessionId = normalizeVisibleSessionId(filters?.visibleSessionId);
    const restrictSessionVisibility = visibleSessionId === undefined ? 0 : 1;
    const allowedSessionId = visibleSessionId ?? null;
    const terms = query.trim().split(/\s+/).filter(Boolean);
    if (terms.length > 0) {
      const ftsExpr = terms.map((t) => `"${t.replace(/"/g, '""')}"*`).join(' OR ');
      try {
        const rows = this.db.query<
          RawMemoryRow,
          [string, string | null, string | null, string | null, string | null, number, string | null, string | null, number]
        >(`
          SELECT m.*
          FROM mod_memories_fts f
          JOIN mod_memories m ON m.rowid = f.rowid
          WHERE mod_memories_fts MATCH ?
            AND (? IS NULL OR m.scope = ?)
            AND (? IS NULL OR m.scope_id = ?)
            AND (? = 0 OR m.scope != 'session' OR (? IS NOT NULL AND m.scope_id = ?))
          ORDER BY bm25(mod_memories_fts), m.updated_at DESC, m.rowid DESC
          LIMIT ?
        `).all(
          ftsExpr,
          filters?.scope ?? null,
          filters?.scope ?? null,
          filters?.scopeId ?? null,
          filters?.scopeId ?? null,
          restrictSessionVisibility,
          allowedSessionId,
          allowedSessionId,
          limit,
        );
        if (rows.length > 0) {
          return rows.map(rowToMemoryRecord).filter((item) => isVisibleToSession(item, visibleSessionId));
        }
      } catch {
        // Fall back to substring scan on malformed FTS syntax
      }
    }
    const lowerTerms = terms.map((t) => t.toLowerCase());
    const fallbackRows = this.db.query<
      RawMemoryRow,
      [string | null, string | null, string | null, string | null, number, string | null, string | null, number]
    >(`
      SELECT *
      FROM mod_memories
      WHERE (? IS NULL OR scope = ?)
        AND (? IS NULL OR scope_id = ?)
        AND (? = 0 OR scope != 'session' OR (? IS NOT NULL AND scope_id = ?))
      ORDER BY updated_at DESC, rowid DESC
      LIMIT ?
    `).all(
      filters?.scope ?? null,
      filters?.scope ?? null,
      filters?.scopeId ?? null,
      filters?.scopeId ?? null,
      restrictSessionVisibility,
      allowedSessionId,
      allowedSessionId,
      1000,
    );
    const all = fallbackRows.map(rowToMemoryRecord).filter((item) => isVisibleToSession(item, visibleSessionId));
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
      readonly visibleSessionId?: string | null | undefined;
      readonly mode?: 'hybrid' | 'lexical' | 'semantic' | undefined;
      readonly includeExpired?: boolean | undefined;
      readonly now?: number | undefined;
      readonly judgmentPort?: JudgmentPort | undefined;
      readonly signal?: AbortSignal | undefined;
    },
  ): Promise<MemorySearchHit[]> {
    if (opts?.signal?.aborted) return [];
    const limit = Math.max(1, Math.min(100, opts?.limit ?? 20));
    const mode = opts?.mode ?? 'hybrid';
    const now = opts?.now ?? Date.now();
    const trimmed = query.trim();
    const visibleSessionId = normalizeVisibleSessionId(opts?.visibleSessionId);
    const restrictSessionVisibility = visibleSessionId === undefined ? 0 : 1;
    const allowedSessionId = visibleSessionId ?? null;

    if (trimmed.length > 0 && mode !== 'lexical') {
      try {
        await this.reindexStale(250, opts?.signal);
      } catch {
        // Degrade gracefully to FTS5 lexical retrieval when embedding provider fails
      }
      if (opts?.signal?.aborted) return [];
    }

    const lexicalRecords = mode !== 'semantic'
      ? this.search(trimmed, limit * 2, {
          scope: opts?.scope,
          scopeId: opts?.scopeId,
          visibleSessionId,
        })
      : [];
    const lexicalRank = new Map<string, number>();
    lexicalRecords.forEach((rec, idx) => {
      lexicalRank.set(rec.id, 1 / (1 + idx));
    });

    const vectorScoreById = new Map<string, number>();
    let vectorSemanticAvailable = this.provider.semanticRetrievalAvailable;
    if (trimmed.length > 0 && mode !== 'lexical') {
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
          vectorSemanticAvailable = queryProvider.semanticRetrievalAvailable;
          const spaceId = querySpaceId;
          const qNormalized = normalizeVector(qVec, CODE_VECTOR_DIMS);
          let vec0Queried = false;
          if (this.vec0Available && opts?.scope === undefined && opts?.scopeId === undefined && visibleSessionId === undefined) {
            try {
              const qBlob = encodeEmbeddingBlob(qNormalized, CODE_VECTOR_DIMS);
              const knn = this.db.query<{ record_id: string; distance: number }, [Uint8Array, number]>(
                'SELECT record_id, distance FROM mod_memory_vec0 WHERE embedding MATCH ? AND k = ?',
              ).all(qBlob, limit * 2);
              vec0Queried = true;
              for (const row of knn) {
                const sim = distanceToSimilarity(row.distance);
                if (sim > 0.05) vectorScoreById.set(row.record_id, sim);
              }
            } catch {
              // Fall through to pure-ts cosine
            }
          }
          if (!vec0Queried) {
            const vecRows = this.db.query<
              { record_id: string; embedding: Uint8Array; scope: string; scope_id: string | null },
              [string, string | null, string | null, string | null, string | null, number, string | null, string | null]
            >(`
              SELECT v.record_id, v.embedding, m.scope, m.scope_id
              FROM mod_memory_vectors v
              JOIN mod_memories m ON m.id = v.record_id
              WHERE v.space_id = ?
                AND (? IS NULL OR m.scope = ?)
                AND (? IS NULL OR m.scope_id = ?)
                AND (? = 0 OR m.scope != 'session' OR (? IS NOT NULL AND m.scope_id = ?))
            `).all(
              spaceId,
              opts?.scope ?? null,
              opts?.scope ?? null,
              opts?.scopeId ?? null,
              opts?.scopeId ?? null,
              restrictSessionVisibility,
              allowedSessionId,
              allowedSessionId,
            );
            if (vecRows.length > 0) {
              const entries = vecRows.map((r, idx) => ({ rowid: idx, embedding: r.embedding }));
              for (const hit of topKCosineSearch(qNormalized, entries, limit * 2)) {
                const recId = vecRows[hit.rowid]?.record_id;
                if (recId && hit.similarity > 0.05) vectorScoreById.set(recId, hit.similarity);
              }
            }
          }
        }
      } catch {
        // Degrade gracefully to FTS5 lexical retrieval when embedding provider fails
      }
    }

    const candidateIds = new Set<string>([...lexicalRank.keys(), ...vectorScoreById.keys()]);
    const hits: MemorySearchHit[] = [];
    for (const id of candidateIds) {
      const rec = this.get(id);
      if (!rec) continue;
      if (opts?.scope !== undefined && rec.scope !== opts.scope) continue;
      if (opts?.scopeId !== undefined && rec.scopeId !== opts.scopeId) continue;
      if (!isVisibleToSession(rec, visibleSessionId)) continue;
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
          : vec > 0 && vectorSemanticAvailable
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

    hits.sort((a, b) => b.score - a.score || b.record.updatedAt - a.record.updatedAt || a.record.id.localeCompare(b.record.id));
    const shortlisted = hits.slice(0, Math.max(limit, 12));

    if (opts?.signal?.aborted) return [];

    if (opts?.judgmentPort && trimmed.length > 0 && shortlisted.length > 1) {
      const controller = new AbortController();
      const onExternalAbort = (): void => {
        controller.abort(opts.signal?.reason ?? new Error('Memory search aborted'));
      };
      opts.signal?.addEventListener('abort', onExternalAbort, { once: true });
      const timer = setTimeout(() => controller.abort(new Error('Memory rerank timed out')), 8_000);
      (timer as unknown as { unref?: () => void }).unref?.();
      try {
        const reranked = await memorySearchRerankBattery.rerank(
          opts.judgmentPort,
          redactLocalText(trimmed),
          shortlisted.slice(0, 10).map((h) => ({
            id: h.record.id,
            content: `${redactLocalText(h.record.title)}: ${redactLocalText(h.record.content).slice(0, 400)}`,
          })),
          { site: 'mod-memory.hybrid-search', signal: controller.signal },
        );
        if (opts.signal?.aborted) return [];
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
        if (opts.signal?.aborted) return [];
        // Fall back to hybrid score ordering
      } finally {
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onExternalAbort);
      }
    }

    if (opts?.signal?.aborted) return [];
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
      this.db.query(
        "UPDATE mod_memory_consolidation_proposals SET status = 'deleted' WHERE status = 'pending' AND (primary_id = ? OR secondary_id = ?)",
      ).run(id, id);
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

  async reviewQueue(opts?: {
    readonly limit?: number | undefined;
    readonly judgmentPort?: JudgmentPort | undefined;
    readonly signal?: AbortSignal | undefined;
  }): Promise<MemoryRecord[]> {
    if (opts?.signal?.aborted) return [];
    const limit = Math.max(1, Math.min(100, opts?.limit ?? 20));
    const all = this.list(undefined, undefined, 500);
    const candidates = all.filter(
      (r) =>
        r.reviewState === 'contradicted'
        || r.reviewState === 'stale'
        || r.confidence < 70
        || (r.writtenBy !== undefined && r.writtenBy !== 'owner'),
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
      if (opts.signal?.aborted) return [];
      const controller = new AbortController();
      const onExternalAbort = (): void => {
        controller.abort(opts.signal?.reason ?? new Error('Memory review queue aborted'));
      };
      opts.signal?.addEventListener('abort', onExternalAbort, { once: true });
      const timer = setTimeout(() => controller.abort(new Error('Memory review priority timed out')), 8_000);
      (timer as unknown as { unref?: () => void }).unref?.();
      try {
        const run = await memoryReviewPriorityBattery.run(
          opts.judgmentPort,
          {
            record: {
              title: redactLocalText(rec.title),
              content: redactLocalText(rec.content).slice(0, 300),
              reviewState: rec.reviewState,
              confidence: rec.confidence,
            },
          },
          { site: 'mod-memory.review-queue', signal: controller.signal },
        );
        if (opts.signal?.aborted) return [];
        const needsReview = run.readings.needs_review;
        run.recordAction(`memory:review-priority:${needsReview.outcome}:${needsReview.verdict}`);
        scored.push({ rec, priority: needsReview.probability });
      } catch {
        if (opts.signal?.aborted) return [];
        scored.push({ rec, priority: rec.reviewState === 'contradicted' ? 0.9 : 0.5 });
      } finally {
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onExternalAbort);
      }
    }
    if (opts.signal?.aborted) return [];
    return scored.sort((a, b) => b.priority - a.priority).slice(0, limit).map((s) => s.rec);
  }

  private collectDeterministicConsolidation(opts?: {
    readonly scope?: 'global' | 'project' | 'session' | undefined;
    readonly now?: number | undefined;
  }): {
    readonly receipt: MemoryConsolidationReceipt;
    readonly proposals: readonly MemoryConsolidationProposal[];
    readonly now: number;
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
      archived: 0,
      proposalsCreated: proposals.length,
    };

    return { receipt, proposals, now };
  }

  consolidate(opts?: { readonly scope?: 'global' | 'project' | 'session' | undefined; readonly dryRun?: boolean | undefined; readonly now?: number | undefined }): {
    readonly receipt: MemoryConsolidationReceipt;
    readonly proposals: readonly MemoryConsolidationProposal[];
  } {
    const { receipt, proposals, now } = this.collectDeterministicConsolidation(opts);
    return this.persistConsolidation(receipt, proposals, opts?.dryRun, { scope: opts?.scope, now });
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
    readonly signal?: AbortSignal | undefined;
  }): Promise<{
    readonly receipt: MemoryConsolidationReceipt;
    readonly proposals: readonly MemoryConsolidationProposal[];
  }> {
    const now = opts?.now ?? Date.now();
    if (opts?.signal?.aborted) {
      return {
        receipt: {
          id: `cons_${randomUUID().slice(0, 10)}`,
          createdAt: now,
          scope: opts?.scope ?? 'all',
          scanned: 0,
          merged: 0,
          archived: 0,
          proposalsCreated: 0,
        },
        proposals: [],
      };
    }
    const base = this.collectDeterministicConsolidation({ scope: opts?.scope, now });
    const proposals: MemoryConsolidationProposal[] = [...base.proposals];
    let merged = 0;

    if (opts?.judgmentPort) {
      const items = this.list(opts.scope, undefined, 200);
      try {
        await this.reindexStale(200, opts.signal);
      } catch {
        // Continue with existing vectors and deterministic consolidation when embedding provider fails
      }
      if (opts.signal?.aborted) {
        return {
          receipt: { ...base.receipt, archived: 0, proposalsCreated: 0 },
          proposals: [],
        };
      }
      const checkedPairs = new Set<string>(
        proposals.filter((p) => p.secondaryId).map((p) => [p.primaryId, p.secondaryId!].sort().join('::')),
      );
      const spaceId = embeddingSpaceKey(this.provider);
      const vecRows = this.db.query<{ record_id: string; embedding: Uint8Array }, [string]>(
        'SELECT record_id, embedding FROM mod_memory_vectors WHERE space_id = ?',
      ).all(spaceId);
      const byId = new Map(items.map((i) => [i.id, i]));
      const vecById = new Map<string, number[]>();
      const scopedBuckets = new Map<
        string,
        {
          readonly rows: { record_id: string; embedding: Uint8Array }[];
          readonly entries: { rowid: number; embedding: Uint8Array }[];
        }
      >();
      for (const row of vecRows) {
        const rec = byId.get(row.record_id);
        if (!rec) continue;
        vecById.set(row.record_id, Array.from(decodeEmbeddingBlob(row.embedding)));
        const bucketKey = `${rec.scope}::${rec.scopeId ?? ''}`;
        let bucket = scopedBuckets.get(bucketKey);
        if (!bucket) {
          bucket = { rows: [], entries: [] };
          scopedBuckets.set(bucketKey, bucket);
        }
        const localIdx = bucket.rows.length;
        bucket.rows.push(row);
        bucket.entries.push({ rowid: localIdx, embedding: row.embedding });
      }

      for (const item of items.slice(0, 40)) {
        if (opts.signal?.aborted) break;
        const vec = vecById.get(item.id);
        if (!vec) continue;
        const bucket = scopedBuckets.get(`${item.scope}::${item.scopeId ?? ''}`);
        if (!bucket || bucket.entries.length < 2) continue;
        const neighbors = topKCosineSearch(vec, bucket.entries, 4)
          .map((n) => ({ id: bucket.rows[n.rowid]?.record_id ?? '', similarity: n.similarity }))
          .filter((n) => n.id && n.id !== item.id && n.similarity >= 0.72);
        for (const nb of neighbors) {
          if (opts.signal?.aborted) break;
          const pairKey = [item.id, nb.id].sort().join('::');
          if (checkedPairs.has(pairKey)) continue;
          checkedPairs.add(pairKey);
          const other = byId.get(nb.id);
          if (!other || other.scope !== item.scope || (other.scopeId ?? '') !== (item.scopeId ?? '')) continue;
          const controller = new AbortController();
          const onExternalAbort = (): void => {
            controller.abort(opts.signal?.reason ?? new Error('Memory consolidation aborted'));
          };
          opts.signal?.addEventListener('abort', onExternalAbort, { once: true });
          const timer = setTimeout(() => controller.abort(new Error('Memory consolidation judgment timed out')), 10_000);
          (timer as unknown as { unref?: () => void }).unref?.();
          try {
            const safeItemText = `${redactLocalText(item.title)}: ${redactLocalText(item.content)}`;
            const safeOtherText = `${redactLocalText(other.title)}: ${redactLocalText(other.content)}`;
            const dupRun = await duplicateAlignmentBattery.run(
              opts.judgmentPort,
              { existing: safeItemText, candidate: safeOtherText },
              { site: 'mod-memory.consolidate', signal: controller.signal },
            );
            const isSameFact = dupRun.readings.same_fact.outcome === 'act' && dupRun.readings.same_fact.verdict === 'yes';
            dupRun.recordAction(isSameFact ? 'memory:consolidate:same-fact' : 'memory:consolidate:distinct');
            if (isSameFact && !opts.signal?.aborted) {
              const surv = await consolidationSurvivorBattery.run(
                opts.judgmentPort,
                {
                  a: { text: safeItemText, updatedAt: item.updatedAt },
                  b: { text: safeOtherText, updatedAt: other.updatedAt },
                },
                { site: 'mod-memory.consolidate', signal: controller.signal },
              );
              const choice = surv.readings.survivor.choice;
              surv.recordAction(`memory:consolidate:survivor:${choice}`);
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
          } finally {
            clearTimeout(timer);
            opts.signal?.removeEventListener('abort', onExternalAbort);
          }
        }
      }
    }

    if (opts?.signal?.aborted) {
      return {
        receipt: { ...base.receipt, archived: 0, proposalsCreated: 0 },
        proposals: [],
      };
    }

    const receipt: MemoryConsolidationReceipt = {
      ...base.receipt,
      merged,
      archived: 0,
      proposalsCreated: proposals.length,
    };
    return this.persistConsolidation(receipt, proposals, opts?.dryRun, { scope: opts?.scope, now });
  }

  private computePairFingerprint(idA: string, idB: string): string | null {
    const [firstId, secondId] = idA <= idB ? [idA, idB] : [idB, idA];
    const first = this.get(firstId);
    const second = this.get(secondId);
    if (!first || !second) return null;
    return `${first.id}:${first.revision}|${second.id}:${second.revision}`;
  }

  private computeConsolidationPlan(
    proposals: readonly MemoryConsolidationProposal[],
    staleOptions?: {
      readonly scope?: 'global' | 'project' | 'session' | undefined;
      readonly now: number;
    },
  ): {
    readonly staleTargets: readonly { readonly id: string; readonly reason: string }[];
    readonly freshProposals: readonly MemoryConsolidationProposal[];
  } {
    const staleTargets: Array<{ readonly id: string; readonly reason: string }> = [];
    if (staleOptions) {
      const liveItems = this.list(staleOptions.scope, undefined, 1000);
      const staleThresholdMs = 90 * 24 * 60 * 60 * 1000;
      for (const item of liveItems) {
        const ageStale = staleOptions.now - item.updatedAt > staleThresholdMs;
        const unusedDecay = item.assessedCount >= 5 && item.referencedCount === 0;
        if ((ageStale || unusedDecay) && item.reviewState !== 'stale') {
          staleTargets.push({
            id: item.id,
            reason: unusedDecay ? 'Never referenced across 5+ assessed turns' : 'Inactive >90 days',
          });
        }
      }
    }

    const existingPending = this.db.query<
      { kind: string; primary_id: string; secondary_id: string | null },
      []
    >("SELECT kind, primary_id, secondary_id FROM mod_memory_consolidation_proposals WHERE status = 'pending'").all();
    const pendingKeys = new Set(
      existingPending.map((r) => canonicalProposalKey(r.kind, r.primary_id, r.secondary_id)),
    );
    const existingKeptPairs = this.db.query<
      {
        kind: string;
        primary_id: string;
        secondary_id: string;
        created_at: number;
        decided_at: number | null;
        kept_fingerprint: string | null;
      },
      []
    >(
      "SELECT kind, primary_id, secondary_id, created_at, decided_at, kept_fingerprint FROM mod_memory_consolidation_proposals WHERE status = 'kept' AND secondary_id IS NOT NULL ORDER BY COALESCE(decided_at, created_at) DESC, created_at DESC, rowid DESC",
    ).all();
    const latestKeptByKey = new Map<string, { readonly watermark: number; readonly fingerprint: string | null }>();
    for (const row of existingKeptPairs) {
      const key = canonicalProposalKey(row.kind, row.primary_id, row.secondary_id);
      if (!latestKeptByKey.has(key)) {
        latestKeptByKey.set(key, {
          watermark: Math.max(row.created_at, row.decided_at ?? row.created_at),
          fingerprint: row.kept_fingerprint,
        });
      }
    }
    const freshProposals = proposals.filter((p) => {
      // Re-verify liveness so deleted memories never yield dangling proposals
      const primary = this.get(p.primaryId);
      if (!primary) return false;
      const secondary = p.secondaryId !== undefined ? this.get(p.secondaryId) : undefined;
      if (p.secondaryId !== undefined && !secondary) return false;

      const key = canonicalProposalKey(p.kind, p.primaryId, p.secondaryId);
      if (pendingKeys.has(key)) return false;
      if (p.secondaryId && secondary) {
        const kept = latestKeptByKey.get(key);
        if (kept) {
          const timestampsUnchanged = primary.updatedAt <= kept.watermark && secondary.updatedAt <= kept.watermark;
          const currentFingerprint = this.computePairFingerprint(p.primaryId, p.secondaryId);
          const revisionsUnchanged = kept.fingerprint === null || currentFingerprint === kept.fingerprint;
          if (timestampsUnchanged && revisionsUnchanged) {
            return false;
          }
        }
      }
      pendingKeys.add(key);
      return true;
    });

    return { staleTargets, freshProposals };
  }

  private persistConsolidation(
    receipt: MemoryConsolidationReceipt,
    proposals: readonly MemoryConsolidationProposal[],
    dryRun?: boolean,
    staleOptions?: {
      readonly scope?: 'global' | 'project' | 'session' | undefined;
      readonly now: number;
    },
  ): {
    readonly receipt: MemoryConsolidationReceipt;
    readonly proposals: readonly MemoryConsolidationProposal[];
  } {
    if (dryRun) {
      const plan = this.computeConsolidationPlan(proposals, staleOptions);
      return {
        receipt: {
          ...receipt,
          archived: receipt.archived + plan.staleTargets.length,
          proposalsCreated: plan.freshProposals.length,
        },
        proposals: plan.freshProposals,
      };
    }
    const runTx = this.db.transaction(() => {
      const plan = this.computeConsolidationPlan(proposals, staleOptions);
      let markedStale = receipt.archived;
      for (const target of plan.staleTargets) {
        const res = this.db.query(
          "UPDATE mod_memories SET review_state = 'stale', stale_reason = ? WHERE id = ? AND review_state != 'stale'",
        ).run(target.reason, target.id);
        if (res.changes > 0) markedStale += 1;
      }

      const freshProposals = plan.freshProposals;
      const persistedReceipt: MemoryConsolidationReceipt = {
        ...receipt,
        archived: markedStale,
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
    });
    return runTx.immediate();
  }

  listConsolidationReceipts(limit = 20): {
    readonly receipts: readonly MemoryConsolidationReceipt[];
    readonly pendingProposals: readonly MemoryConsolidationProposal[];
  } {
    const runRows = this.db.query<
      { id: string; created_at: number; scope: string; scanned: number; merged: number; archived: number; proposals_created: number },
      [number]
    >('SELECT * FROM mod_memory_consolidation_runs ORDER BY created_at DESC, rowid DESC LIMIT ?').all(limit);
    const propRows = this.db.query<
      { id: string; kind: string; status: string; primary_id: string; secondary_id: string | null; summary: string; created_at: number },
      []
    >("SELECT * FROM mod_memory_consolidation_proposals WHERE status = 'pending' ORDER BY created_at DESC, rowid DESC LIMIT 100").all();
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
    let deletedVecId: string | undefined;
    const result = this.db.transaction((): { readonly ok: boolean; readonly status: string } => {
      const prop = this.db.query<
        { id: string; kind: string; primary_id: string; secondary_id: string | null; status: string },
        [string]
      >('SELECT id, kind, primary_id, secondary_id, status FROM mod_memory_consolidation_proposals WHERE id = ?').get(proposalId);
      if (!prop) throw new Error(`Consolidation proposal not found: ${proposalId}`);
      if (prop.status !== 'pending') {
        throw new Error(`Consolidation proposal "${proposalId}" is already ${prop.status}`);
      }
      if (action === 'merge') {
        if (!prop.secondary_id) {
          throw new Error(`Consolidation proposal "${proposalId}" has no secondary record to merge`);
        }
        const primary = this.get(prop.primary_id);
        const secondary = this.get(prop.secondary_id);
        if (!primary || !secondary) {
          throw new Error(
            `Cannot merge consolidation proposal "${proposalId}": referenced memory record no longer exists`,
          );
        }
        const mergedContent = primary.content.includes(secondary.content)
          ? primary.content
          : `${primary.content}\n\n${secondary.content}`;
        const mergedWrittenBy = (primary.writtenBy && primary.writtenBy !== 'owner')
          ? primary.writtenBy
          : (secondary.writtenBy && secondary.writtenBy !== 'owner')
            ? secondary.writtenBy
            : (primary.writtenBy ?? secondary.writtenBy);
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
          ...(mergedWrittenBy ? { writtenBy: mergedWrittenBy } : {}),
          ...(primary.validFrom !== undefined ? { validFrom: primary.validFrom } : {}),
          ...(primary.validUntil !== undefined ? { validUntil: primary.validUntil } : {}),
        });
        this.db.query('DELETE FROM mod_memory_vectors WHERE record_id = ?').run(secondary.id);
        this.db.query('DELETE FROM mod_memories WHERE id = ?').run(secondary.id);
        deletedVecId = secondary.id;
        const now = Date.now();
        this.db.query("UPDATE mod_memory_consolidation_proposals SET status = 'merged', decided_at = ? WHERE id = ?").run(now, proposalId);
        this.db.query(
          "UPDATE mod_memory_consolidation_proposals SET status = 'merged', decided_at = ? WHERE status = 'pending' AND (primary_id = ? OR secondary_id = ?)",
        ).run(now, prop.secondary_id, prop.secondary_id);
        return { ok: true, status: 'merged' };
      }
      if (action === 'delete') {
        const deletedId = prop.secondary_id ?? prop.primary_id;
        this.db.query('DELETE FROM mod_memory_vectors WHERE record_id = ?').run(deletedId);
        this.db.query('DELETE FROM mod_memories WHERE id = ?').run(deletedId);
        deletedVecId = deletedId;
        const now = Date.now();
        this.db.query("UPDATE mod_memory_consolidation_proposals SET status = 'deleted', decided_at = ? WHERE id = ?").run(now, proposalId);
        this.db.query(
          "UPDATE mod_memory_consolidation_proposals SET status = 'deleted', decided_at = ? WHERE status = 'pending' AND (primary_id = ? OR secondary_id = ?)",
        ).run(now, deletedId, deletedId);
        return { ok: true, status: 'deleted' };
      }
      const now = Date.now();
      const keptFingerprint = prop.secondary_id
        ? this.computePairFingerprint(prop.primary_id, prop.secondary_id)
        : null;
      this.db.query(
        "UPDATE mod_memory_consolidation_proposals SET status = 'kept', decided_at = ?, kept_fingerprint = ? WHERE id = ?",
      ).run(now, keptFingerprint, proposalId);
      if (prop.kind === 'stale') {
        this.db.query(
          "UPDATE mod_memories SET review_state = 'reviewed', stale_reason = NULL, updated_at = ?, assessed_count = CASE WHEN referenced_count = 0 THEN 0 ELSE assessed_count END WHERE id = ?",
        ).run(now, prop.primary_id);
      }
      return { ok: true, status: 'kept' };
    })();

    if (deletedVecId && this.vec0Available) {
      try { this.db.query('DELETE FROM mod_memory_vec0 WHERE record_id = ?').run(deletedVecId); } catch { /* ignore */ }
    }
    return result;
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
    readonly isSessionExposed?: ((sessionId: string) => boolean) | undefined;
    readonly isNonOwnerSession?: ((sessionId: string) => boolean) | undefined;
    readonly getSessionProjectId?: ((sessionId: string) => string | undefined) | undefined;
    readonly getCallerPrincipal?: (() => { readonly kind: 'owner' | 'device'; readonly deviceId?: string | undefined } | undefined) | undefined;
    readonly onUntrustedRead?: ((info: { readonly sessionId: string; readonly origin: string; readonly content: string }) => void) | undefined;
    readonly embeddingProvider?: EmbeddingProvider | undefined;
    readonly onReady?: ((handle: MemoryModuleHandle | null) => void) | undefined;
    readonly onConsolidationReceipt?: ((receipt: MemoryConsolidationReceipt, formatted: string) => void) | undefined;
  },
): GoodVibesModule {
  let store: MemoryStore | null = null;
  let usageTracker: MemoryUsageTracker | null = null;
  let scheduler: MemoryConsolidationScheduler | null = null;
  let disposed = false;
  let generation = 0;
  let disposeController: AbortController | null = null;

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
      disposed = false;
      generation += 1;
      const gen = generation;
      disposeController?.abort(new Error('Memory module re-initialized'));
      const activeDisposeController = new AbortController();
      disposeController = activeDisposeController;
      scheduler?.stop();
      usageTracker?.dispose();
      const s = getStore();
      const isActive = (): boolean => !disposed && gen === generation && !activeDisposeController.signal.aborted;
      const assertActive = (): MemoryStore => {
        if (!isActive()) {
          throw new Error('Memory module disposed');
        }
        return s;
      };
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
          const activeStore = assertActive();
          const caller = options?.getCallerPrincipal?.();
          const saveInput = caller?.kind === 'device'
            ? {
                ...p,
                writtenBy: `device:${caller.deviceId?.trim() || 'unknown'}`,
                provenance: [...(p.provenance ?? []), `device:${caller.deviceId?.trim() || 'unknown'}`],
              }
            : p;
          const rec = activeStore.save(saveInput);
          if (isActive()) {
            await activeStore.indexRecords([rec], activeDisposeController.signal).catch(() => {});
          }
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
          const activeStore = assertActive();
          const hits = await activeStore.hybridSearch(p.query, {
            limit: p.limit ?? 20,
            scope: p.scope,
            scopeId: p.scopeId,
            mode: p.mode,
            includeExpired: p.includeExpired,
            judgmentPort: options?.judgmentPort?.(),
            signal: activeDisposeController.signal,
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
        handler: async (p) => ({ memories: assertActive().list(p?.scope, p?.scopeId) }),
      });
      ctx.registerRpc({
        method: 'memory.get',
        riskClass: 'read',
        description: 'Fetch a single memory record by ID',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => ({ record: assertActive().get(p.id) }),
      });
      ctx.registerRpc({
        method: 'memory.delete',
        riskClass: 'write',
        description: 'Delete a memory entry',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => ({ deleted: assertActive().delete(p.id) }),
      });
      ctx.registerRpc({
        method: 'memory.vectorStats',
        riskClass: 'read',
        description: 'Inspect vector backend, embedding space, and reindex backlog for memories',
        inputSchema: z.object({}).optional(),
        handler: async () => assertActive().vectorStats(),
      });
      ctx.registerRpc({
        method: 'memory.reindex',
        riskClass: 'write',
        description: 'Re-embed stale or unindexed memory records',
        inputSchema: z.object({ limit: z.number().int().positive().max(2000).optional() }).optional(),
        handler: async (p) => assertActive().reindexStale(p?.limit ?? 500, activeDisposeController.signal),
      });
      ctx.registerRpc({
        method: 'memory.usageStats',
        riskClass: 'read',
        description: 'Summarize memory temporal status, staleness, and turn-injection usage metrics',
        inputSchema: z.object({}).optional(),
        handler: async () => assertActive().usageStats(),
      });
      ctx.registerRpc({
        method: 'memory.reviewQueue',
        riskClass: 'read',
        description: 'List memories prioritized for owner review',
        inputSchema: z.object({ limit: z.number().int().positive().max(100).optional() }).optional(),
        handler: async (p) => ({
          records: await assertActive().reviewQueue({
            limit: p?.limit ?? 20,
            judgmentPort: options?.judgmentPort?.(),
            signal: activeDisposeController.signal,
          }),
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
          const activeStore = assertActive();
          const result = await activeStore.consolidateAsync({
            scope: p?.scope,
            dryRun: p?.dryRun,
            judgmentPort: options?.judgmentPort?.(),
            signal: activeDisposeController.signal,
          });
          return { ...result, summary: formatConsolidationReceipt(result.receipt) };
        },
      });
      ctx.registerRpc({
        method: 'memory.consolidation.receipts',
        riskClass: 'read',
        description: 'List memory consolidation run receipts and pending proposals',
        inputSchema: z.object({ limit: z.number().int().positive().max(100).optional() }).optional(),
        handler: async (p) => assertActive().listConsolidationReceipts(p?.limit ?? 20),
      });
      ctx.registerRpc({
        method: 'memory.consolidation.decide',
        riskClass: 'write',
        description: 'Approve merge, delete, or keep for a pending memory consolidation proposal',
        inputSchema: z.object({
          proposalId: z.string().min(1),
          action: z.enum(['merge', 'delete', 'keep']),
        }),
        handler: async (p) => assertActive().decideProposal(p.proposalId, p.action),
      });
      ctx.registerRpc({
        method: 'memory.curate',
        riskClass: 'read',
        description: 'Score candidate memory durability, secret safety, and class via System One batteries',
        inputSchema: z.object({ text: z.string().trim().min(1) }),
        handler: async (p) => {
          assertActive();
          const safe = redactLocalText(p.text);
          if (safe !== p.text) {
            return { evaluatedBy: 'rule', promote: false, containsSecret: true, kind: 'fact', durability: 0 };
          }
          const port = options?.judgmentPort?.();
          if (!port) {
            return { evaluatedBy: 'classic', promote: safe.length >= 16, containsSecret: false, kind: 'fact', durability: 2 };
          }
          const controller = new AbortController();
          const onDisposeAbort = (): void => controller.abort(activeDisposeController.signal.reason ?? new Error('Memory module disposed'));
          activeDisposeController.signal.addEventListener('abort', onDisposeAbort, { once: true });
          const timer = setTimeout(() => controller.abort(new Error('Memory curation timed out')), 15_000);
          (timer as unknown as { unref?: () => void }).unref?.();
          try {
            const [scoreRun, classRun] = await Promise.all([
              curatorScoreBattery.run(port, { text: safe }, { site: 'mod-memory.curate', signal: controller.signal }),
              memoryClassBattery.run(port, { text: safe }, { site: 'mod-memory.curate', signal: controller.signal }),
            ]);
            if (!isActive()) {
              throw new Error('Memory module disposed');
            }
            const containsSecret = !(scoreRun.readings.contains_secret.outcome === 'act' && scoreRun.readings.contains_secret.verdict === 'no');
            const durability = scoreRun.readings.durability.level;
            const kind = classRun.readings.kind.choice;
            const promote = !containsSecret && durability >= 2;
            scoreRun.recordAction(promote ? 'memory:promote' : 'memory:drop');
            classRun.recordAction(`memory:class:${kind}`);
            return { evaluatedBy: 'system-one', promote, containsSecret, kind, durability };
          } finally {
            clearTimeout(timer);
            activeDisposeController.signal.removeEventListener('abort', onDisposeAbort);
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
        execute: async (input, toolCtx) => {
          const activeStore = assertActive();
          const parsed = input as {
            title: string;
            content: string;
            scope?: 'global' | 'project' | 'session';
            tags?: string[];
            cls?: MemoryClass;
            provenance?: string[];
          };
          const sessionId = toolCtx?.sessionId ?? '';
          const trimmedSessionId = sessionId.trim();
          const nonOwner = Boolean(options?.isNonOwnerSession?.(sessionId));
          const exposed = Boolean(trimmedSessionId && options?.isSessionExposed?.(sessionId));

          let effectiveScope: 'global' | 'project' | 'session' | undefined = parsed.scope;
          let scopeId: string | undefined;

          if (nonOwner) {
            const projectId = trimmedSessionId ? options?.getSessionProjectId?.(sessionId)?.trim() : undefined;
            if (!projectId) {
              return {
                output: 'Non-owner session cannot save memories without a scoped project.',
                isError: true,
              };
            }
            if (parsed.scope === 'global' || parsed.scope === 'session') {
              return {
                output: `Non-owner session cannot save memories with scope "${parsed.scope}"; only project scope is permitted.`,
                isError: true,
              };
            }
            effectiveScope = 'project';
            scopeId = projectId;
          } else if (parsed.scope === 'project') {
            const projectId = trimmedSessionId ? options?.getSessionProjectId?.(sessionId)?.trim() : undefined;
            if (!projectId) {
              return {
                output: 'Cannot save project-scoped memory without an active project for this session.',
                isError: true,
              };
            }
            effectiveScope = 'project';
            scopeId = projectId;
          } else if (parsed.scope === 'session') {
            if (!trimmedSessionId) {
              return {
                output: 'Cannot save session-scoped memory without an active session.',
                isError: true,
              };
            }
            effectiveScope = 'session';
            scopeId = trimmedSessionId;
          }

          const saved = activeStore.save({
            title: parsed.title,
            content: parsed.content,
            scope: effectiveScope,
            ...(scopeId !== undefined ? { scopeId } : {}),
            tags: parsed.tags,
            cls: parsed.cls,
            ...(exposed
              ? {
                  writtenBy: `exposed-session:${sessionId}`,
                  provenance: [...(parsed.provenance ?? []), `session:${sessionId}`],
                }
              : nonOwner
                ? {
                    writtenBy: `non-owner-session:${trimmedSessionId || 'unknown'}`,
                    provenance: [...(parsed.provenance ?? []), ...(trimmedSessionId ? [`session:${trimmedSessionId}`] : [])],
                  }
                : {}),
          });
          if (isActive()) {
            await activeStore.indexRecords([saved], activeDisposeController.signal).catch(() => {});
          }
          return { output: `Saved memory ${saved.id}: ${saved.title}`, detail: saved.id };
        },
      });
      ctx.registerTool?.({
        name: 'memory_search',
        description: 'Search saved cross-session memories using hybrid FTS5 + semantic vectors.',
        riskClass: 'read',
        inputSchema: z.object({ query: z.string(), limit: z.number().int().positive().max(25).optional() }),
        activityLabel: (i) => `Searching memories for "${String((i as { query?: unknown })?.query ?? '')}"`,
        execute: async (input, toolCtx) => {
          const activeStore = assertActive();
          const parsed = input as { query: string; limit?: number };
          const sessionId = toolCtx?.sessionId ?? '';
          const nonOwner = Boolean(options?.isNonOwnerSession?.(sessionId));
          let scopeFilter: { readonly scope: 'project'; readonly scopeId: string } | undefined;
          if (nonOwner) {
            const projectId = sessionId ? options?.getSessionProjectId?.(sessionId)?.trim() : undefined;
            if (!projectId) {
              return {
                output: 'Non-owner session cannot search owner memories without a scoped project.',
                isError: true,
              };
            }
            scopeFilter = { scope: 'project', scopeId: projectId };
          }
          const trimmedSessionId = sessionId.trim();
          const rawHits = await activeStore.hybridSearch(parsed.query, {
            limit: parsed.limit ?? 10,
            ...(scopeFilter ?? { visibleSessionId: trimmedSessionId || null }),
            judgmentPort: options?.judgmentPort?.(),
            signal: activeDisposeController.signal,
          });
          if (!isActive()) {
            throw new Error('Memory module disposed');
          }
          const hits = scopeFilter
            ? rawHits.filter((h) => h.record.scope === scopeFilter.scope && h.record.scopeId === scopeFilter.scopeId)
            : rawHits.filter(
                (h) => h.record.scope !== 'session' || (Boolean(trimmedSessionId) && h.record.scopeId === trimmedSessionId),
              );
          const summary = hits
            .map((h) => {
              const nonOwnerWriter = h.record.writtenBy && h.record.writtenBy !== 'owner' ? h.record.writtenBy : undefined;
              if (nonOwnerWriter && toolCtx?.sessionId) {
                options?.onUntrustedRead?.({
                  sessionId: toolCtx.sessionId,
                  origin: `memory:${nonOwnerWriter}`,
                  content: `${h.record.title}: ${h.record.content}`,
                });
              }
              const tag = nonOwnerWriter ? ` [external-agent:${nonOwnerWriter}]` : '';
              return `- [${h.record.id} | ${h.record.cls} | ${h.retrievalMode}]${tag} ${h.record.title}: ${h.record.content}`;
            })
            .join('\n');
          return { output: summary || 'No matching memories found.', detail: `${hits.length} results` };
        },
      });
    },
    dispose() {
      disposed = true;
      generation += 1;
      disposeController?.abort(new Error('Memory module disposed'));
      disposeController = null;
      scheduler?.stop();
      scheduler = null;
      usageTracker?.dispose();
      usageTracker = null;
      store = null;
      options?.onReady?.(null);
    },
  });
}

export * from './batteries.ts';
export * from './scheduler.ts';
