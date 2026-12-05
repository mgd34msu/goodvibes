import { createHomeGraphSourceIdentityIndexes, homeGraphSourceIdentityIndexes } from './store-homegraph-source-selector.js';
import { createHomeGraphNodeIdentityIndexes, homeGraphNodeIdentityIndexes } from './store-homegraph-node-selector.js';
import { createSemanticNodeIdentityIndex, semanticNodeIdentityIndexSql } from './store-semantic-node-selector.js';
import { createSemanticFactIdentityIndex, semanticFactIdentityIndexSql } from './store-semantic-fact-selector.js';
import { createKnowledgeRowRevisions, knowledgeRowRevisionTriggers } from './store-row-revisions.js';
import { createKnowledgeNodeContentRevisions, knowledgeNodeContentRevisionTriggers } from './store-node-content-revisions.js';
import { createKnowledgeNodeActivationCache, knowledgeNodeActivationCacheSql, knowledgeNodeActivationCacheDeleteSql } from './store-node-activation-cache.js';
import { createGeneratedProjectionIdentityIndex, generatedProjectionIdentityIndexSql } from './store-generated-projection-selector.js';
import { createArtifactReferenceIndexes, artifactReferenceIndexes } from './store-artifact-references.js';
import type { SqlDatabase } from '../state/sqlite-store.js';
import { knowledgeRecordTableSql } from './store-schema-validation-data.js';
import { planningSourceIdentityIndexSql } from './store-planning-source-selector.js';
import { createProjectWorkPlanTaskTable } from './store-work-plan-tasks.js';
import { createNativeCiContinuationTable } from './store-native-ci-continuation.js';
import { createKnowledgeEdgeChanges } from './store-edge-generations.js';
import { createNativeConversationCaptureTable } from './store-native-intake.js';
import { createNativeWorkSettlementTable, createNativeWorkExecutionTable, createNativeWorkExecutionIntentTable } from './store-native-work-execution.js';
import { createWorkLedgerTable } from './store-work-ledger.js';
import { join } from 'node:path';
import { validateSchedule, type AutomationScheduleDefinition } from '../automation/schedules.js';
import { parseJsonValue, rowObject } from './store-row-mappers.js';
import type {
  KnowledgeConsolidationStatus,
  KnowledgeScheduleRecord,
  KnowledgeSourceType,
  KnowledgeUsageKind,
} from './types.js';

import type {
  KNOWLEDGE_CANDIDATE_STATUSES,
  KNOWLEDGE_SOURCE_TYPES,
  KNOWLEDGE_USAGE_KINDS,
} from '@goodvibes/engine/daemon-api/knowledge-route-types';

type SameValues<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
/**
 * The daemon's routes refuse values outside its lists, so each list must name exactly
 * the store's values: a value added to one side and not the other fails to compile here.
 */
const KNOWLEDGE_ROUTE_VALUES_MATCH_STORE: readonly [
  SameValues<KnowledgeUsageKind, typeof KNOWLEDGE_USAGE_KINDS[number]>,
  SameValues<KnowledgeConsolidationStatus, typeof KNOWLEDGE_CANDIDATE_STATUSES[number]>,
  SameValues<KnowledgeSourceType, typeof KNOWLEDGE_SOURCE_TYPES[number]>,
] = [true, true, true];
void KNOWLEDGE_ROUTE_VALUES_MATCH_STORE;

export const DEFAULT_KNOWLEDGE_DB_FILE = 'knowledge-wiki.sqlite';
// Versioned writer barriers preserve old saved identities while new writers
// register project defaults and store native activation dependency versions.
export { KNOWLEDGE_SCHEMA_VERSION } from './store-schema-version.js';

export function resolveKnowledgeDbPathFromControlPlaneDir(
  controlPlaneDir: string,
  dbFileName = DEFAULT_KNOWLEDGE_DB_FILE,
): string {
  return join(controlPlaneDir, dbFileName);
}

export function nowMs(): number {
  return Date.now();
}

export {
  stableText,
  uniq,
  parseJsonValue,
  mapSourceRow,
  mapNodeRow,
  mapEdgeRow,
  mapIssueRow,
  mapExtractionRow,
  mapJobRunRow,
  mapRefinementTaskRow,
  mapUsageRow,
  mapCandidateRow,
  mapReportRow,
  mapNodeRevisionRow,
  mapSemanticEnrichmentStateRow,
} from './store-row-mappers.js';

export function createSchema(db: Pick<SqlDatabase, 'run'> & Partial<Pick<SqlDatabase, 'exec'>>): void {
  createNativeConversationCaptureTable(db);
  createWorkLedgerTable(db);
  createNativeWorkExecutionTable(db);
  createNativeWorkExecutionIntentTable(db);
  createNativeWorkSettlementTable(db);
  createNativeCiContinuationTable(db);
  db.run(knowledgeRecordTableSql.knowledge_sources);
  db.run(`CREATE INDEX IF NOT EXISTS idx_knowledge_sources_canonical_uri ON knowledge_sources(canonical_uri)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_knowledge_sources_updated_at ON knowledge_sources(updated_at)`);
  db.run(planningSourceIdentityIndexSql);
  createProjectWorkPlanTaskTable(db);
  db.run(knowledgeRecordTableSql.knowledge_nodes);
  db.run(`CREATE UNIQUE INDEX IF NOT EXISTS idx_knowledge_nodes_kind_slug ON knowledge_nodes(kind, slug)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_knowledge_nodes_updated_at ON knowledge_nodes(updated_at)`);
  db.run(`
    CREATE TABLE IF NOT EXISTS knowledge_edges (
      id TEXT PRIMARY KEY,
      from_kind TEXT NOT NULL,
      from_id TEXT NOT NULL,
      to_kind TEXT NOT NULL,
      to_id TEXT NOT NULL,
      relation TEXT NOT NULL,
      weight REAL NOT NULL,
      metadata TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      gv_revision TEXT NOT NULL DEFAULT ''
    )
  `);
  db.run(`CREATE UNIQUE INDEX IF NOT EXISTS idx_knowledge_edges_unique ON knowledge_edges(from_kind, from_id, to_kind, to_id, relation)`);
  createKnowledgeEdgeChanges(db);
  db.run(`
    CREATE TABLE IF NOT EXISTS knowledge_issues (
      id TEXT PRIMARY KEY,
      severity TEXT NOT NULL,
      code TEXT NOT NULL,
      message TEXT NOT NULL,
      status TEXT NOT NULL,
      source_id TEXT,
      node_id TEXT,
      metadata TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `);
  db.run(`CREATE INDEX IF NOT EXISTS idx_knowledge_issues_code ON knowledge_issues(code)`);
  db.run(knowledgeRecordTableSql.knowledge_extractions);
  db.run(`CREATE UNIQUE INDEX IF NOT EXISTS idx_knowledge_extractions_source_id ON knowledge_extractions(source_id)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_knowledge_extractions_format ON knowledge_extractions(format)`);
  db.run(`
    CREATE TABLE IF NOT EXISTS knowledge_job_runs (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL,
      status TEXT NOT NULL,
      mode TEXT NOT NULL,
      requested_at INTEGER NOT NULL,
      started_at INTEGER,
      completed_at INTEGER,
      error TEXT,
      result TEXT NOT NULL DEFAULT '{}',
      metadata TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `);
  db.run(`CREATE INDEX IF NOT EXISTS idx_knowledge_job_runs_job_id ON knowledge_job_runs(job_id)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_knowledge_job_runs_requested_at ON knowledge_job_runs(requested_at)`);
  db.run(`
    CREATE TABLE IF NOT EXISTS knowledge_refinement_tasks (
      id TEXT PRIMARY KEY,
      space_id TEXT NOT NULL,
      subject_kind TEXT,
      subject_id TEXT,
      subject_title TEXT,
      subject_type TEXT,
      gap_id TEXT,
      issue_id TEXT,
      state TEXT NOT NULL,
      priority TEXT NOT NULL,
      trigger TEXT NOT NULL,
      budget TEXT NOT NULL DEFAULT '{}',
      attempt_count INTEGER NOT NULL DEFAULT 0,
      blocked_reason TEXT,
      trace TEXT NOT NULL DEFAULT '[]',
      metadata TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `);
  db.run(`CREATE INDEX IF NOT EXISTS idx_knowledge_refinement_space_state ON knowledge_refinement_tasks(space_id, state)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_knowledge_refinement_gap ON knowledge_refinement_tasks(gap_id)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_knowledge_refinement_subject ON knowledge_refinement_tasks(subject_kind, subject_id)`);
  db.run(`
    CREATE TABLE IF NOT EXISTS knowledge_usage_records (
      id TEXT PRIMARY KEY,
      target_kind TEXT NOT NULL,
      target_id TEXT NOT NULL,
      usage_kind TEXT NOT NULL,
      task TEXT,
      session_id TEXT,
      score REAL,
      metadata TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL
    )
  `);
  db.run(`CREATE INDEX IF NOT EXISTS idx_knowledge_usage_target ON knowledge_usage_records(target_kind, target_id)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_knowledge_usage_created_at ON knowledge_usage_records(created_at)`);
  db.run(`
    CREATE TABLE IF NOT EXISTS knowledge_consolidation_candidates (
      id TEXT PRIMARY KEY,
      candidate_type TEXT NOT NULL,
      status TEXT NOT NULL,
      subject_kind TEXT NOT NULL,
      subject_id TEXT NOT NULL,
      title TEXT NOT NULL,
      summary TEXT,
      score REAL NOT NULL,
      evidence TEXT NOT NULL DEFAULT '[]',
      suggested_memory_class TEXT,
      suggested_scope TEXT,
      decided_at INTEGER,
      decided_by TEXT,
      metadata TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `);
  db.run(`CREATE INDEX IF NOT EXISTS idx_knowledge_candidates_subject ON knowledge_consolidation_candidates(subject_kind, subject_id)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_knowledge_candidates_status ON knowledge_consolidation_candidates(status)`);
  db.run(`
    CREATE TABLE IF NOT EXISTS knowledge_consolidation_reports (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      summary TEXT NOT NULL,
      highlights TEXT NOT NULL DEFAULT '[]',
      metrics TEXT NOT NULL DEFAULT '{}',
      metadata TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `);
  db.run(`CREATE INDEX IF NOT EXISTS idx_knowledge_reports_kind ON knowledge_consolidation_reports(kind)`);
  db.run(`
    CREATE TABLE IF NOT EXISTS knowledge_schedules (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL,
      label TEXT NOT NULL,
      enabled INTEGER NOT NULL,
      schedule TEXT NOT NULL,
      last_run_at INTEGER,
      next_run_at INTEGER,
      metadata TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `);
  db.run(`CREATE INDEX IF NOT EXISTS idx_knowledge_schedules_job_id ON knowledge_schedules(job_id)`);
  db.run(`
    CREATE TABLE IF NOT EXISTS knowledge_node_revisions (
      id TEXT PRIMARY KEY,
      node_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      change_kind TEXT NOT NULL,
      changed_fields TEXT NOT NULL DEFAULT '[]',
      kind TEXT NOT NULL,
      slug TEXT NOT NULL,
      title TEXT NOT NULL,
      summary TEXT,
      aliases TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL,
      confidence INTEGER NOT NULL,
      source_id TEXT,
      metadata TEXT NOT NULL DEFAULT '{}',
      node_created_at INTEGER NOT NULL,
      node_updated_at INTEGER NOT NULL,
      recorded_at INTEGER NOT NULL
    )
  `);
  db.run(`CREATE UNIQUE INDEX IF NOT EXISTS idx_knowledge_node_revisions_unique ON knowledge_node_revisions(node_id, revision)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_knowledge_node_revisions_node ON knowledge_node_revisions(node_id)`);
  db.run(`
    CREATE TABLE IF NOT EXISTS knowledge_semantic_enrichment_state (
      source_id TEXT PRIMARY KEY,
      text_hash TEXT,
      enriched_at INTEGER,
      metadata TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `);
  const exec = db.exec;
  if (exec) {
    const native = { run: (sql: string) => db.run(sql), exec: (sql: string, params?: Parameters<SqlDatabase['exec']>[1]) => exec.call(db, sql, params) };
    createKnowledgeRowRevisions(native);
    createKnowledgeNodeContentRevisions(native);
    createKnowledgeNodeActivationCache(native);
    createGeneratedProjectionIdentityIndex(native);
    createArtifactReferenceIndexes(native);
    createSemanticFactIdentityIndex(native);
    createSemanticNodeIdentityIndex(native);
    createHomeGraphNodeIdentityIndexes(native);
    createHomeGraphSourceIdentityIndexes(native);
  }
  else {
    // Schema documentation collects DDL without constructing a database.
    db.run('PRAGMA recursive_triggers = OFF');
    for (const [, sql] of knowledgeRowRevisionTriggers) db.run(sql);
    for (const [, sql] of knowledgeNodeContentRevisionTriggers) db.run(sql);
    db.run(knowledgeNodeActivationCacheSql);
    db.run(knowledgeNodeActivationCacheDeleteSql);
    db.run(generatedProjectionIdentityIndexSql);
    for (const index of artifactReferenceIndexes) db.run(index.sql);
    db.run(semanticFactIdentityIndexSql);
    db.run(semanticNodeIdentityIndexSql);
    for (const index of homeGraphNodeIdentityIndexes) db.run(index.sql);
    for (const index of homeGraphSourceIdentityIndexes) db.run(index.sql);
  }

}

export function getKnowledgeSchemaStatements(): readonly string[] {
  const statements: string[] = [];
  createSchema({
    run(sql: string): void {
      const normalized = sql.trim();
      if (normalized.length > 0) statements.push(normalized);
    },
  });
  return statements;
}

export function renderKnowledgeSchemaSql(): string {
  return `${getKnowledgeSchemaStatements()
    .map((statement) => statement.endsWith(';') ? statement : `${statement};`)
    .join('\n\n')}\n`;
}

/**
 * A stored schedule that does not parse or does not validate loads as a disabled
 * schedule that names the problem, instead of a default the scheduler later
 * throws on. Reading must never fail the whole store for one bad row, and a
 * schedule listed as enabled must be one that can actually run.
 */
function readStoredSchedule(raw: unknown): { readonly schedule: AutomationScheduleDefinition; readonly invalid?: string } {
  const unusable: AutomationScheduleDefinition = { kind: 'at', at: 0 };
  if (typeof raw !== 'string') return { schedule: unusable, invalid: 'the stored schedule is missing' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { schedule: unusable, invalid: 'the stored schedule is not valid JSON' };
  }
  const kind = typeof parsed === 'object' && parsed !== null ? (parsed as { kind?: unknown }).kind : undefined;
  if (kind !== 'at' && kind !== 'every' && kind !== 'cron') return { schedule: unusable, invalid: 'the stored schedule has no known kind' };
  try {
    validateSchedule(parsed as AutomationScheduleDefinition);
  } catch (error) {
    return { schedule: unusable, invalid: `the stored schedule is not usable: ${error instanceof Error ? error.message : String(error)}` };
  }
  return { schedule: parsed as AutomationScheduleDefinition };
}

export function mapScheduleRow(columns: string[], values: unknown[]): KnowledgeScheduleRecord {
  const row = rowObject(columns, values);
  const { schedule, invalid } = readStoredSchedule(row.schedule);
  return {
    id: String(row.id),
    jobId: String(row.job_id),
    label: String(row.label),
    enabled: invalid === undefined && Boolean(row.enabled),
    schedule,
    ...(typeof row.last_run_at === 'number' ? { lastRunAt: Number(row.last_run_at) } : {}),
    ...(typeof row.next_run_at === 'number' && invalid === undefined ? { nextRunAt: Number(row.next_run_at) } : {}),
    metadata: {
      ...parseJsonValue<Record<string, unknown>>(row.metadata, {}),
      ...(invalid !== undefined ? { disabledReason: `${invalid}; the schedule was disabled instead of running with a made-up time. Recreate it to run again.` } : {}),
    },
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}
