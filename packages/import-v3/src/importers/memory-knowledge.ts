import { Database } from 'bun:sqlite';
import { chmodSync, lstatSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { MOD_KNOWLEDGE_EDGES_DDL, MOD_KNOWLEDGE_NODES_DDL } from '@goodvibes/contracts';
import { redactLocalText } from '@goodvibes/redaction';
import {
  copyContainedFileNoFollow,
  deterministicId,
  ensureMemoryTable,
  extractBoundedArrayFromJson,
  type ImportContext,
  isSafeContainedFile,
  MAX_IMPORT_SQLITE_BYTES,
  MAX_IMPORT_SQLITE_EXTRACTED_BYTES,
  MAX_IMPORT_SQLITE_ROWS,
  safeErrorSummary,
  sanitizeHttpUrl,
  slugify,
} from './shared.ts';

const MEMORY_TABLE_ALLOWED_COLS: ReadonlySet<string> = new Set([
  'id', 'scope', 'scope_id', 'scopeId', 'project', 'title', 'summary', 'detail', 'content', 'body', 'tags_json', 'tags', 'updated_at', 'updatedAt',
]);
const KNOWLEDGE_NODES_ALLOWED_COLS: ReadonlySet<string> = new Set([
  'id', 'space', 'kind', 'slug', 'title', 'body', 'content', 'summary', 'source_uri', 'revision', 'updated_at',
]);
const KNOWLEDGE_EDGES_ALLOWED_COLS: ReadonlySet<string> = new Set([
  'id', 'from_id', 'source_id', 'to_id', 'target_id', 'relation', 'kind', 'created_at',
]);

function openReadOnlyStagedSqlite(
  sourceRoot: string,
  sourceRootReal: string,
  dbFile: string,
): { readonly db: Database; readonly cleanup: () => void } {
  const dbStat = lstatSync(dbFile);
  if (dbStat.isSymbolicLink() || !dbStat.isFile()) {
    throw new Error(`Refused non-regular SQLite database "${basename(dbFile)}"`);
  }
  let totalBytes = dbStat.size;
  const sidecarsToCopy: string[] = [];
  for (const suffix of ['-wal', '-shm', '-journal']) {
    const sidecar = `${dbFile}${suffix}`;
    if (isSafeContainedFile(sourceRoot, sourceRootReal, sidecar)) {
      totalBytes += lstatSync(sidecar).size;
      sidecarsToCopy.push(suffix);
    }
  }
  if (totalBytes > MAX_IMPORT_SQLITE_BYTES) {
    throw new Error(
      `SQLite database "${basename(dbFile)}" (including sidecars) exceeds import size limit (${totalBytes} > ${MAX_IMPORT_SQLITE_BYTES} bytes)`,
    );
  }
  const stageDir = mkdtempSync(join(tmpdir(), 'gv-import-v3-sqlite-'));
  try { chmodSync(stageDir, 0o700); } catch { /* ignore */ }
  let db: Database | null = null;
  try {
    const base = basename(dbFile);
    const stagedDb = join(stageDir, base);
    let remaining = MAX_IMPORT_SQLITE_BYTES;
    const copiedMain = copyContainedFileNoFollow(sourceRoot, sourceRootReal, dbFile, stagedDb, remaining);
    remaining -= copiedMain;
    try { chmodSync(stagedDb, 0o600); } catch { /* ignore */ }
    for (const suffix of sidecarsToCopy) {
      const sidecar = `${dbFile}${suffix}`;
      const stagedSidecar = `${stagedDb}${suffix}`;
      const copiedSidecar = copyContainedFileNoFollow(sourceRoot, sourceRootReal, sidecar, stagedSidecar, remaining);
      remaining -= copiedSidecar;
      try { chmodSync(stagedSidecar, 0o600); } catch { /* ignore */ }
    }
    // Recover and checkpoint any uncheckpointed WAL / missing -shm on the private staged copy
    // (source v3 files are NEVER touched), then reopen strictly `{ readonly: true }` with
    // `PRAGMA trusted_schema = OFF` and `PRAGMA query_only = ON` so untrusted SQLite schemas
    // cannot evaluate unsafe functions, triggers, or virtual tables.
    let recoveryDb: Database | null = null;
    try {
      recoveryDb = new Database(stagedDb);
      recoveryDb.exec('PRAGMA trusted_schema = OFF;');
      recoveryDb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      recoveryDb.exec('PRAGMA journal_mode = DELETE;');
    } catch {
      // If the staged copy is already non-WAL or read-only compatible, proceed to readonly open
    } finally {
      try { recoveryDb?.close(); } catch { /* ignore */ }
    }
    db = new Database(stagedDb, { readonly: true });
    db.exec('PRAGMA trusted_schema = OFF;');
    db.exec('PRAGMA query_only = ON;');
    return {
      db,
      cleanup: () => {
        try { db?.close(); } catch { /* ignore */ }
        try { rmSync(stageDir, { recursive: true, force: true }); } catch { /* ignore */ }
      },
    };
  } catch (err) {
    try { db?.close(); } catch { /* ignore */ }
    try { rmSync(stageDir, { recursive: true, force: true }); } catch { /* ignore */ }
    throw err;
  }
}

function knowledgeDbSpacePrefix(sqliteRel: string): string {
  const base = basename(sqliteRel, '.sqlite').toLowerCase();
  if (base === 'knowledge-wiki') return 'wiki';
  if (base === 'knowledge-home-graph') return 'home-graph';
  if (base === 'knowledge-agent') return 'agent';
  if (base === 'memory') return 'memory';
  return 'default';
}

function selectNonGeneratedAllowedColumns(
  srcDb: Database,
  tableName: string,
  allowedCols: ReadonlySet<string>,
): readonly string[] {
  // Use `PRAGMA table_xinfo` (falling back to `PRAGMA table_info`, which also omits generated columns)
  // to strictly exclude virtual/stored generated columns (`hidden !== 0`) and prevent schema-amplification DoS.
  let cols: Array<{ readonly name: string; readonly hidden?: number | undefined }>;
  try {
    cols = srcDb.query<{ name: string; hidden: number }, []>(`PRAGMA table_xinfo("${tableName}")`).all();
  } catch {
    cols = srcDb.query<{ name: string }, []>(`PRAGMA table_info("${tableName}")`).all();
  }
  const selected: string[] = [];
  for (const col of cols) {
    if (col.hidden !== undefined && col.hidden !== 0) continue;
    if (!allowedCols.has(col.name) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(col.name)) continue;
    selected.push(col.name);
  }
  return selected;
}

function estimateRowExtractedBytes(row: Readonly<Record<string, unknown>>): number {
  let bytes = 32;
  for (const val of Object.values(row)) {
    if (typeof val === 'string') {
      bytes += val.length * 2;
    } else if (val instanceof Uint8Array) {
      bytes += val.byteLength;
    } else {
      bytes += 16;
    }
  }
  return bytes;
}

export function importMemoryAndKnowledge(ctx: ImportContext): {
  readonly memoriesImported: number;
  readonly knowledgeNodesImported: number;
  readonly knowledgeEdgesImported: number;
} {
  let memoriesImported = 0;
  let knowledgeNodesImported = 0;
  let knowledgeEdgesImported = 0;

  // 4. Read-only import of v3 memories & knowledge graph (`shared/memory.sqlite` + `shared/knowledge.sqlite`)
  const ensureKnowledgeTables = (): void => {
    ctx.sink.db.exec(MOD_KNOWLEDGE_NODES_DDL);
    ctx.sink.db.exec(MOD_KNOWLEDGE_EDGES_DDL);
  };

  for (const sqliteRel of [
    join('shared', 'memory.sqlite'),
    join('shared', 'knowledge.sqlite'),
    join('daemon', 'knowledge-wiki.sqlite'),
    join('daemon', 'knowledge-home-graph.sqlite'),
    join('daemon', 'knowledge-agent.sqlite'),
  ]) {
    const dbFile = ctx.resolveSrc(sqliteRel);
    if (!ctx.safeFile(dbFile)) continue;
    let staged: { readonly db: Database; readonly cleanup: () => void } | null = null;
    try {
      staged = openReadOnlyStagedSqlite(ctx.sourceDirReal, ctx.sourceDirReal, dbFile);
      const srcDb = staged.db;
      const masterTables = srcDb
        .query<{ name: string; sql: string | null }, []>("SELECT name, sql FROM sqlite_master WHERE type='table'")
        .all();
      const tables = new Set<string>();
      for (const tbl of masterTables) {
        if (typeof tbl.sql === 'string' && /^\s*CREATE\s+VIRTUAL\s+TABLE\b/i.test(tbl.sql)) {
          ctx.addWarning(`Skipped untrusted SQLite virtual table "${tbl.name}" in ${sqliteRel}`);
          continue;
        }
        tables.add(tbl.name);
      }

      const memTable = tables.has('memory_records') ? 'memory_records' : tables.has('memories') ? 'memories' : undefined;
      if (memTable) ensureMemoryTable(ctx.sink);
      if (tables.has('knowledge_nodes')) ensureKnowledgeTables();

      let extractedBytes = 0;
      let hitByteCap = false;
      let txMemoriesImported = 0;
      let txKnowledgeNodesImported = 0;
      let txKnowledgeEdgesImported = 0;
      const importSqliteTx = ctx.sink.db.transaction(() => {
        // 4a. Memories (`memory_records` uses `summary`/`detail` and `project` column; maps v3 `workspace` scope -> v4 `project`)
        if (memTable) {
          const safeCols = selectNonGeneratedAllowedColumns(srcDb, memTable, MEMORY_TABLE_ALLOWED_COLS);
          if (safeCols.length === 0) {
            ctx.addWarning(`Skipped ${sqliteRel} (${memTable}): no safe non-generated columns found`);
          } else {
            const colListSql = safeCols.map((c) => `"${c}"`).join(', ');
            const query = srcDb.query<Record<string, unknown>, [number]>(`SELECT ${colListSql} FROM "${memTable}" LIMIT ?`);
            const insert = ctx.sink.db.query(
              'INSERT OR IGNORE INTO mod_memories (id, scope, scope_id, title, content, tags_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
            );
            let idx = 0;
            for (const r of query.iterate(MAX_IMPORT_SQLITE_ROWS)) {
              extractedBytes += estimateRowExtractedBytes(r);
              if (extractedBytes > MAX_IMPORT_SQLITE_EXTRACTED_BYTES) {
                hitByteCap = true;
                ctx.addWarning(`Truncated ${sqliteRel} (${memTable}) import at ${MAX_IMPORT_SQLITE_EXTRACTED_BYTES} extracted bytes`);
                break;
              }
              const detail = typeof r['detail'] === 'string' && r['detail'].trim()
                ? r['detail'].trim()
                : typeof r['content'] === 'string' && r['content'].trim()
                  ? r['content'].trim()
                  : typeof r['body'] === 'string' && r['body'].trim()
                    ? r['body'].trim()
                    : typeof r['summary'] === 'string' && r['summary'].trim()
                      ? r['summary'].trim()
                      : '';
              if (!detail) {
                idx += 1;
                continue;
              }
              const rawTitle = typeof r['summary'] === 'string' && r['summary'].trim()
                ? r['summary'].trim()
                : typeof r['title'] === 'string' && r['title'].trim()
                  ? r['title'].trim()
                  : detail.split('\n')[0]!.slice(0, 80);
              const id = typeof r['id'] === 'string' && r['id'].trim()
                ? `v3_${r['id'].trim()}`
                : deterministicId('mem', `${sqliteRel}:${idx}:${rawTitle}:${detail}`);
              const rawScope = typeof r['scope'] === 'string' ? r['scope'].trim().toLowerCase() : 'global';
              const scope = rawScope === 'workspace' || rawScope === 'project'
                ? 'project'
                : rawScope === 'session'
                  ? 'session'
                  : 'global';
              const scopeId = typeof r['scope_id'] === 'string' && r['scope_id'].trim()
                ? r['scope_id'].trim()
                : typeof r['scopeId'] === 'string' && r['scopeId'].trim()
                  ? r['scopeId'].trim()
                  : typeof r['project'] === 'string' && r['project'].trim()
                    ? r['project'].trim()
                    : null;
              let tags: string[] = ['v3-import'];
              const rawTags = r['tags_json'] ?? r['tags'];
              if (typeof rawTags === 'string') {
                try {
                  const parsedTags = JSON.parse(rawTags) as unknown;
                  if (Array.isArray(parsedTags)) {
                    tags = [...new Set(['v3-import', ...parsedTags.filter((t): t is string => typeof t === 'string').map((t) => redactLocalText(t))])];
                  }
                } catch {
                  const split = rawTags.split(',').map((s) => redactLocalText(s.trim())).filter(Boolean);
                  tags = [...new Set(['v3-import', ...split])];
                }
              }
              const updatedAt = typeof r['updated_at'] === 'number'
                ? r['updated_at']
                : typeof r['updatedAt'] === 'number'
                  ? r['updatedAt']
                  : Date.now();
              const res = insert.run(id, scope, scopeId, redactLocalText(rawTitle), redactLocalText(detail), JSON.stringify(tags), updatedAt);
              if (res.changes > 0) txMemoriesImported += 1;
              idx += 1;
            }
            if (!hitByteCap && idx >= MAX_IMPORT_SQLITE_ROWS) {
              ctx.addWarning(`Truncated ${sqliteRel} (${memTable}) import at ${MAX_IMPORT_SQLITE_ROWS} rows`);
            }
          }
        }

        // 4b. Knowledge graph nodes & edges (handles real v3 `kind` column & per-DB spaces without FK failures)
        if (!hitByteCap && tables.has('knowledge_nodes')) {
          const safeNodeCols = selectNonGeneratedAllowedColumns(srcDb, 'knowledge_nodes', KNOWLEDGE_NODES_ALLOWED_COLS);
          if (safeNodeCols.length === 0) {
            ctx.addWarning(`Skipped ${sqliteRel} (knowledge_nodes): no safe non-generated columns found`);
          } else {
            const dbSpace = knowledgeDbSpacePrefix(sqliteRel);
            const nodeIdMap = new Map<string, string>();
            const nodeQuery = srcDb.query<Record<string, unknown>, [number]>(
              `SELECT ${safeNodeCols.map((c) => `"${c}"`).join(', ')} FROM "knowledge_nodes" LIMIT ?`,
            );
            const insertNode = ctx.sink.db.query(
              'INSERT OR IGNORE INTO mod_knowledge_nodes (id, space, slug, title, body, source_uri, revision, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            );
            const lookupNode = ctx.sink.db.query<{ id: string }, [string, string, string]>(
              'SELECT id FROM mod_knowledge_nodes WHERE id = ? OR (space = ? AND slug = ?) LIMIT 1',
            );
            let idx = 0;
            for (const n of nodeQuery.iterate(MAX_IMPORT_SQLITE_ROWS)) {
              extractedBytes += estimateRowExtractedBytes(n);
              if (extractedBytes > MAX_IMPORT_SQLITE_EXTRACTED_BYTES) {
                hitByteCap = true;
                ctx.addWarning(`Truncated ${sqliteRel} (knowledge_nodes) import at ${MAX_IMPORT_SQLITE_EXTRACTED_BYTES} extracted bytes`);
                break;
              }
              const title = typeof n['title'] === 'string' && n['title'].trim() ? n['title'].trim() : `node_${idx + 1}`;
              const explicitSpace = typeof n['space'] === 'string' && n['space'].trim() ? n['space'].trim() : '';
              const rawKind = typeof n['kind'] === 'string' && n['kind'].trim() ? n['kind'].trim() : '';
              const space = explicitSpace
                ? explicitSpace
                : rawKind
                  ? (dbSpace === 'default' ? rawKind : `${dbSpace}:${rawKind}`)
                  : dbSpace;
              const slug = typeof n['slug'] === 'string' && n['slug'].trim() ? n['slug'].trim() : slugify(title);
              const origId = typeof n['id'] === 'string' && n['id'].trim() ? n['id'].trim() : `${space}:${slug}:${idx}`;
              const rawNodeId = typeof n['id'] === 'string' && n['id'].trim() ? n['id'].trim() : '';
              const newId = rawNodeId
                ? (dbSpace === 'default' || dbSpace === 'memory' ? `v3_${rawNodeId}` : `v3_${dbSpace}_${rawNodeId}`)
                : deterministicId('kn', `${sqliteRel}:${origId}`);
              const body = typeof n['body'] === 'string'
                ? n['body']
                : typeof n['content'] === 'string'
                  ? n['content']
                  : typeof n['summary'] === 'string'
                    ? n['summary']
                    : '';
              const rawSourceUri = typeof n['source_uri'] === 'string' && n['source_uri'].trim() ? n['source_uri'].trim() : null;
              const sourceUri = rawSourceUri ? (sanitizeHttpUrl(rawSourceUri) ?? redactLocalText(rawSourceUri)) : null;
              const revision = typeof n['revision'] === 'number' ? n['revision'] : 1;
              const updatedAt = typeof n['updated_at'] === 'number' ? n['updated_at'] : Date.now();
              const res = insertNode.run(newId, space, slug, redactLocalText(title), redactLocalText(body), sourceUri, revision, updatedAt);
              if (res.changes > 0) {
                nodeIdMap.set(origId, newId);
                txKnowledgeNodesImported += 1;
              } else {
                const existing = lookupNode.get(newId, space, slug);
                if (existing) {
                  nodeIdMap.set(origId, existing.id);
                }
              }
              idx += 1;
            }
            if (!hitByteCap && idx >= MAX_IMPORT_SQLITE_ROWS) {
              ctx.addWarning(`Truncated ${sqliteRel} (knowledge_nodes) import at ${MAX_IMPORT_SQLITE_ROWS} rows`);
            }
            if (!hitByteCap && tables.has('knowledge_edges')) {
              const safeEdgeCols = selectNonGeneratedAllowedColumns(srcDb, 'knowledge_edges', KNOWLEDGE_EDGES_ALLOWED_COLS);
              if (safeEdgeCols.length > 0) {
                const edgeQuery = srcDb.query<Record<string, unknown>, [number]>(
                  `SELECT ${safeEdgeCols.map((c) => `"${c}"`).join(', ')} FROM "knowledge_edges" LIMIT ?`,
                );
                const insertEdge = ctx.sink.db.query(
                  'INSERT OR IGNORE INTO mod_knowledge_edges (id, from_id, to_id, relation, created_at) VALUES (?, ?, ?, ?, ?)',
                );
                let edgeIdx = 0;
                for (const e of edgeQuery.iterate(MAX_IMPORT_SQLITE_ROWS)) {
                  extractedBytes += estimateRowExtractedBytes(e);
                  if (extractedBytes > MAX_IMPORT_SQLITE_EXTRACTED_BYTES) {
                    hitByteCap = true;
                    ctx.addWarning(`Truncated ${sqliteRel} (knowledge_edges) import at ${MAX_IMPORT_SQLITE_EXTRACTED_BYTES} extracted bytes`);
                    break;
                  }
                  const fromOrig = typeof e['from_id'] === 'string' ? e['from_id'] : typeof e['source_id'] === 'string' ? e['source_id'] : '';
                  const toOrig = typeof e['to_id'] === 'string' ? e['to_id'] : typeof e['target_id'] === 'string' ? e['target_id'] : '';
                  const fromId = nodeIdMap.get(fromOrig);
                  const toId = nodeIdMap.get(toOrig);
                  if (!fromId || !toId) {
                    edgeIdx += 1;
                    continue;
                  }
                  const relation = typeof e['relation'] === 'string' ? e['relation'] : typeof e['kind'] === 'string' ? e['kind'] : 'related';
                  const rawEdgeId = typeof e['id'] === 'string' && e['id'].trim() ? e['id'].trim() : '';
                  const edgeId = rawEdgeId
                    ? (dbSpace === 'default' || dbSpace === 'memory' ? `v3_${rawEdgeId}` : `v3_${dbSpace}_${rawEdgeId}`)
                    : deterministicId('ke', `${sqliteRel}:${fromId}:${toId}:${relation}:${edgeIdx}`);
                  const createdAt = typeof e['created_at'] === 'number' ? e['created_at'] : Date.now();
                  const res = insertEdge.run(edgeId, fromId, toId, redactLocalText(relation), createdAt);
                  if (res.changes > 0) txKnowledgeEdgesImported += 1;
                  edgeIdx += 1;
                }
                if (!hitByteCap && edgeIdx >= MAX_IMPORT_SQLITE_ROWS) {
                  ctx.addWarning(`Truncated ${sqliteRel} (knowledge_edges) import at ${MAX_IMPORT_SQLITE_ROWS} rows`);
                }
              }
            }
          }
        }
      });
      importSqliteTx();
      memoriesImported += txMemoriesImported;
      knowledgeNodesImported += txKnowledgeNodesImported;
      knowledgeEdgesImported += txKnowledgeEdgesImported;
    } catch (err) {
      ctx.addWarning(`Could not import ${sqliteRel}: ${safeErrorSummary(err)}`);
    } finally {
      staged?.cleanup();
    }
  }

  return { memoriesImported, knowledgeNodesImported, knowledgeEdgesImported };
}

export function importNotes(ctx: ImportContext): number {
  let notesImported = 0;
  // 15. Notes (`agent/notes/notes.json`, `shared/notes.json`) -> `mod_memories` tagged `["v3-import","note"]`
  for (const rel of [join('agent', 'notes', 'notes.json'), join('shared', 'notes.json')]) {
    const full = ctx.resolveSrc(rel);
    if (!ctx.safeFile(full)) continue;
    try {
      const list = extractBoundedArrayFromJson(JSON.parse(ctx.readSafeText(full)), ['notes', 'items'], rel, ctx.addWarning);
      if (list.length > 0) {
        ensureMemoryTable(ctx.sink);
        const insert = ctx.sink.db.query(
          'INSERT OR IGNORE INTO mod_memories (id, scope, scope_id, title, content, tags_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        );
        let txNotesImported = 0;
        const tx = ctx.sink.db.transaction(() => {
          for (let idx = 0; idx < list.length; idx += 1) {
            const item = list[idx];
            if (!item || typeof item !== 'object') continue;
            const r = item as Record<string, unknown>;
            const body = typeof r['body'] === 'string' ? r['body'] : typeof r['content'] === 'string' ? r['content'] : typeof r['text'] === 'string' ? r['text'] : '';
            if (!body.trim()) continue;
            const title = typeof r['title'] === 'string' && r['title'].trim() ? r['title'].trim() : body.trim().split('\n')[0]!.slice(0, 80);
            const id = typeof r['id'] === 'string' && r['id'].trim()
              ? `v3_note_${r['id'].trim()}`
              : deterministicId('note', `${rel}:${idx}:${title}:${body}`);
            const res = insert.run(id, 'global', null, redactLocalText(title), redactLocalText(body), '["v3-import","note"]', Date.now());
            if (res.changes > 0) txNotesImported += 1;
          }
        });
        tx();
        notesImported += txNotesImported;
      }
    } catch (err) {
      ctx.addWarning(`Could not import ${rel}: ${safeErrorSummary(err)}`);
    }
  }
  return notesImported;
}
