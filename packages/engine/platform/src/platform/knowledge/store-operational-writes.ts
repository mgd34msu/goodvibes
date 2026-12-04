import type { SQLiteStore } from '../state/sqlite-store.js';
import { logger } from '../utils/logger.js';
import { nowMs, stableText, uniq } from './store-schema.js';
import type {
  KnowledgeConsolidationCandidateRecord,
  KnowledgeConsolidationCandidateUpsertInput,
  KnowledgeConsolidationReportRecord,
  KnowledgeConsolidationReportUpsertInput,
  KnowledgeJobRunRecord,
  KnowledgeJobRunUpsertInput,
  KnowledgeUsageRecord,
  KnowledgeUsageUpsertInput,
} from './types.js';
import { knowledgeJobRunLifecycle } from './types.js';

/**
 * Retained job-run history cap (stored rows). Runs are
 * append-per-execution; without a cap the history accretes one record per run
 * for the daemon's whole life and survives restarts (the incident's ~1,400
 * zero-result self-improvement objects were this class).
 */
export const MAX_RETAINED_JOB_RUNS = 500;

/**
 * Retained usage-record cap. Every `recordUsage` call adds a row and nothing but
 * deleting the target removed one. The readers that score from usage (packet
 * counts, consolidation stats) read at most the newest 10,000 rows inside a
 * 30-day window, so older rows beyond that can never change a result. Pruning
 * waits for a tenth of slack so the oldest-first sort is not paid on every write.
 */
const MAX_RETAINED_USAGE_RECORDS = 10_000;
const USAGE_RETENTION_SLACK = MAX_RETAINED_USAGE_RECORDS / 10;

/**
 * Retained consolidation-report cap. A daily light and a weekly deep run each
 * add one report; 100 keeps about three months of both and nothing else reads
 * older ones.
 */
export const MAX_RETAINED_CONSOLIDATION_REPORTS = 100;

export interface KnowledgeOperationalWriteHost {
  readonly sqlite: SQLiteStore;
  readonly jobRuns: Map<string, KnowledgeJobRunRecord>;
  readonly usageRecords: Map<string, KnowledgeUsageRecord>;
  readonly usageCount: { value: number | undefined };
  readonly consolidationCandidates: Map<string, KnowledgeConsolidationCandidateRecord>;
  readonly consolidationReports: Map<string, KnowledgeConsolidationReportRecord>;
  readonly init: () => Promise<void>;
  readonly save: () => Promise<void>;
  readonly getConsolidationCandidateBySubject: (
    subjectKind: KnowledgeConsolidationCandidateRecord['subjectKind'],
    subjectId: string,
    candidateType: KnowledgeConsolidationCandidateRecord['candidateType'],
  ) => KnowledgeConsolidationCandidateRecord | null;
}

export async function upsertKnowledgeJobRun(
  host: KnowledgeOperationalWriteHost,
  input: KnowledgeJobRunUpsertInput,
): Promise<KnowledgeJobRunRecord> {
  await host.init();
  const existing = input.id ? host.jobRuns.get(input.id) : null;
  if (existing && (input.status !== existing.status || knowledgeJobRunLifecycle.next(existing.status).length === 0)) {
    // A late or duplicate writer must not move a settled run back to queued/running, nor
    // rewrite a settled run. The caller sees the refusal as a returned status other than its own.
    const move = knowledgeJobRunLifecycle.check(existing.status, input.status);
    if (!move.ok) {
      logger.warn('[knowledge-store] job run left as is', { runId: existing.id, reason: move.reason });
      return existing;
    }
  }
  const now = nowMs();
  const _error = stableText(input.error);
  const record: KnowledgeJobRunRecord = {
    id: existing?.id ?? input.id ?? `kjr-${crypto.randomUUID()}`,
    jobId: input.jobId,
    status: input.status,
    mode: input.mode,
    requestedAt: input.requestedAt ?? existing?.requestedAt ?? now,
    ...(typeof input.startedAt === 'number' ? { startedAt: input.startedAt } : existing?.startedAt ? { startedAt: existing.startedAt } : {}),
    ...(typeof input.completedAt === 'number' ? { completedAt: input.completedAt } : existing?.completedAt ? { completedAt: existing.completedAt } : {}),
    ...(_error !== null ? { error: _error } : existing?.error ? { error: existing.error } : {}),
    result: {
      ...(existing?.result ?? {}),
      ...(input.result ?? {}),
    },
    metadata: {
      ...(existing?.metadata ?? {}),
      ...(input.metadata ?? {}),
    },
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
  host.sqlite.run(`
    INSERT OR REPLACE INTO knowledge_job_runs (
      id, job_id, status, mode, requested_at, started_at, completed_at, error, result, metadata, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `, [
    record.id,
    record.jobId,
    record.status,
    record.mode,
    record.requestedAt,
    record.startedAt ?? null,
    record.completedAt ?? null,
    record.error ?? null,
    JSON.stringify(record.result),
    JSON.stringify(record.metadata),
    record.createdAt,
    now,
  ]);
  host.jobRuns.set(record.id, record);
  // Retention on write: keep the stored run history bounded.
  pruneKnowledgeJobRuns(host.sqlite, host.jobRuns, MAX_RETAINED_JOB_RUNS);
  await host.save();
  return record;
}

/**
 * Bound the retained job-run history to `keep` records. Active (queued /
 * running) runs are never pruned; settled runs beyond the cap are deleted
 * oldest-first, so the history cannot accrete without bound across uptime
 * or restarts. Also the MemoryGovernor's trim hook for this store (a real
 * reclaim: the rows and their decoded records go). Two counting statements
 * when nothing is over the cap.
 */
export function pruneKnowledgeJobRuns(
  sqlite: SQLiteStore,
  jobRuns: Map<string, KnowledgeJobRunRecord>,
  keep: number,
): number {
  const cap = Math.max(0, Math.trunc(keep));
  if (!sqlite.isReady || !(jobRuns.size > cap)) return 0;
  const counts = sqlite.exec("SELECT COUNT(*), COALESCE(SUM(status IN ('queued', 'running')), 0) FROM knowledge_job_runs")[0]?.values[0];
  const drop = Number(counts?.[0] ?? 0) - Math.max(cap, Number(counts?.[1] ?? 0));
  if (!(drop > 0)) return 0;
  const ids = sqlite.exec("SELECT id FROM knowledge_job_runs WHERE status NOT IN ('queued', 'running') ORDER BY updated_at ASC LIMIT ?", [drop])[0]?.values ?? [];
  for (const [id] of ids) {
    sqlite.run('DELETE FROM knowledge_job_runs WHERE id = ?', [String(id)]);
    jobRuns.delete(String(id));
  }
  return ids.length;
}

/** Drops one settled run; an active run is kept. Returns whether a row was removed. */
export async function deleteKnowledgeJobRun(host: KnowledgeOperationalWriteHost, id: string): Promise<boolean> {
  await host.init();
  const run = host.jobRuns.get(id);
  if (!run || run.status === 'queued' || run.status === 'running') return false;
  host.jobRuns.delete(id);
  host.sqlite.run('DELETE FROM knowledge_job_runs WHERE id = ?', [id]);
  await host.save();
  return true;
}

export async function upsertKnowledgeUsageRecord(
  host: KnowledgeOperationalWriteHost,
  input: KnowledgeUsageUpsertInput,
  assertCurrent?: () => void,
): Promise<KnowledgeUsageRecord> {
  await host.init();
  assertCurrent?.();
  const _task = stableText(input.task);
  const _sessionId = stableText(input.sessionId);
  const record: KnowledgeUsageRecord = {
    id: input.id ?? `kuse-${crypto.randomUUID()}`,
    targetKind: input.targetKind,
    targetId: input.targetId,
    usageKind: input.usageKind,
    ...(_task !== null ? { task: _task } : {}),
    ...(_sessionId !== null ? { sessionId: _sessionId } : {}),
    ...(typeof input.score === 'number' && Number.isFinite(input.score) ? { score: Number(input.score) } : {}),
    metadata: { ...(input.metadata ?? {}) },
    createdAt: nowMs(),
  };
  host.sqlite.run(`
    INSERT OR REPLACE INTO knowledge_usage_records (
      id, target_kind, target_id, usage_kind, task, session_id, score, metadata, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `, [
    record.id,
    record.targetKind,
    record.targetId,
    record.usageKind,
    record.task ?? null,
    record.sessionId ?? null,
    record.score ?? null,
    JSON.stringify(record.metadata),
    record.createdAt,
  ]);
  host.usageRecords.set(record.id, record);
  if (host.usageRecords.size > MAX_RETAINED_USAGE_RECORDS + USAGE_RETENTION_SLACK) {
    pruneKnowledgeUsageRecords(host.sqlite, host.usageRecords, MAX_RETAINED_USAGE_RECORDS);
  }
  await host.save();
  return record;
}

/**
 * Appends usage records in one statement (one transaction with its commit)
 * and returns how many were written. The retained count is read at most
 * once per process until it nears the cap, then kept by adding what this
 * process writes; pruning reads it again before deleting anything.
 */
export async function appendKnowledgeUsageRecords(
  host: KnowledgeOperationalWriteHost,
  inputs: readonly KnowledgeUsageUpsertInput[],
): Promise<number> {
  await host.init();
  if (inputs.length === 0) return 0;
  const createdAt = nowMs();
  const rows = inputs.map((input) => {
    const task = stableText(input.task);
    const sessionId = stableText(input.sessionId);
    return [input.id ?? `kuse-${crypto.randomUUID()}`, input.targetKind, input.targetId, input.usageKind, task, sessionId,
      typeof input.score === 'number' && Number.isFinite(input.score) ? Number(input.score) : null,
      JSON.stringify({ ...(input.metadata ?? {}) }), createdAt] as const;
  });
  // Nine values a row; a chunk stays far below SQLite's bound-value limit.
  for (let start = 0; start < rows.length; start += 500) {
    const chunk = rows.slice(start, start + 500);
    host.sqlite.run(`INSERT OR REPLACE INTO knowledge_usage_records (
      id, target_kind, target_id, usage_kind, task, session_id, score, metadata, created_at
    ) VALUES ${chunk.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ')}`, chunk.flat());
  }
  host.usageCount.value = host.usageCount.value === undefined ? undefined : host.usageCount.value + rows.length;
  if ((host.usageCount.value ??= host.usageRecords.size) > MAX_RETAINED_USAGE_RECORDS + USAGE_RETENTION_SLACK) {
    pruneKnowledgeUsageRecords(host.sqlite, host.usageRecords, MAX_RETAINED_USAGE_RECORDS);
    host.usageCount.value = undefined;
  }
  await host.save();
  return rows.length;
}

/** Delete the oldest usage records beyond `keep`: one ordered read over the created_at index and one DELETE. */
export function pruneKnowledgeUsageRecords(
  sqlite: SQLiteStore,
  usageRecords: Map<string, KnowledgeUsageRecord>,
  keep: number,
): number {
  const drop = usageRecords.size - Math.max(0, Math.trunc(keep));
  if (!sqlite.isReady || !(drop > 0)) return 0;
  const oldest = 'SELECT id FROM knowledge_usage_records ORDER BY created_at ASC LIMIT ?';
  const ids = sqlite.exec(oldest, [drop])[0]?.values ?? [];
  sqlite.run(`DELETE FROM knowledge_usage_records WHERE id IN (${oldest})`, [drop]);
  for (const [id] of ids) usageRecords.delete(String(id));
  return ids.length;
}

export async function upsertKnowledgeConsolidationCandidate(
  host: KnowledgeOperationalWriteHost,
  input: KnowledgeConsolidationCandidateUpsertInput,
): Promise<KnowledgeConsolidationCandidateRecord> {
  await host.init();
  const existing = input.id
    ? host.consolidationCandidates.get(input.id)
    : host.getConsolidationCandidateBySubject(input.subjectKind, input.subjectId, input.candidateType);
  const now = nowMs();
  const _summary = stableText(input.summary);
  const _suggestedMemoryClass = stableText(input.suggestedMemoryClass);
  const _suggestedScope = stableText(input.suggestedScope);
  const _decidedBy = stableText(input.decidedBy);
  const record: KnowledgeConsolidationCandidateRecord = {
    id: existing?.id ?? input.id ?? `kcand-${crypto.randomUUID()}`,
    candidateType: input.candidateType,
    status: input.status ?? existing?.status ?? 'open',
    subjectKind: input.subjectKind,
    subjectId: input.subjectId,
    title: input.title.trim(),
    ...(_summary !== null ? { summary: _summary } : existing?.summary ? { summary: existing.summary } : {}),
    score: Number(input.score),
    evidence: uniq(input.evidence ?? existing?.evidence),
    ...(_suggestedMemoryClass !== null ? { suggestedMemoryClass: _suggestedMemoryClass } : existing?.suggestedMemoryClass ? { suggestedMemoryClass: existing.suggestedMemoryClass } : {}),
    ...(_suggestedScope !== null ? { suggestedScope: _suggestedScope } : existing?.suggestedScope ? { suggestedScope: existing.suggestedScope } : {}),
    ...(typeof input.decidedAt === 'number' ? { decidedAt: input.decidedAt } : existing?.decidedAt ? { decidedAt: existing.decidedAt } : {}),
    ...(_decidedBy !== null ? { decidedBy: _decidedBy } : existing?.decidedBy ? { decidedBy: existing.decidedBy } : {}),
    metadata: {
      ...(existing?.metadata ?? {}),
      ...(input.metadata ?? {}),
    },
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
  host.sqlite.run(`
    INSERT OR REPLACE INTO knowledge_consolidation_candidates (
      id, candidate_type, status, subject_kind, subject_id, title, summary, score,
      evidence, suggested_memory_class, suggested_scope, decided_at, decided_by, metadata, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `, [
    record.id,
    record.candidateType,
    record.status,
    record.subjectKind,
    record.subjectId,
    record.title,
    record.summary ?? null,
    record.score,
    JSON.stringify([...record.evidence]),
    record.suggestedMemoryClass ?? null,
    record.suggestedScope ?? null,
    record.decidedAt ?? null,
    record.decidedBy ?? null,
    JSON.stringify(record.metadata),
    record.createdAt,
    record.updatedAt,
  ]);
  host.consolidationCandidates.set(record.id, record);
  await host.save();
  return record;
}

export async function upsertKnowledgeConsolidationReport(
  host: KnowledgeOperationalWriteHost,
  input: KnowledgeConsolidationReportUpsertInput,
): Promise<KnowledgeConsolidationReportRecord> {
  await host.init();
  const existing = input.id ? host.consolidationReports.get(input.id) : null;
  const now = nowMs();
  const record: KnowledgeConsolidationReportRecord = {
    id: existing?.id ?? input.id ?? `krep-${crypto.randomUUID()}`,
    kind: input.kind,
    title: input.title.trim(),
    summary: input.summary.trim(),
    highlights: uniq(input.highlights ?? existing?.highlights),
    metrics: {
      ...(existing?.metrics ?? {}),
      ...(input.metrics ?? {}),
    },
    metadata: {
      ...(existing?.metadata ?? {}),
      ...(input.metadata ?? {}),
    },
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
  host.sqlite.run(`
    INSERT OR REPLACE INTO knowledge_consolidation_reports (
      id, kind, title, summary, highlights, metrics, metadata, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `, [
    record.id,
    record.kind,
    record.title,
    record.summary,
    JSON.stringify([...record.highlights]),
    JSON.stringify(record.metrics),
    JSON.stringify(record.metadata),
    record.createdAt,
    record.updatedAt,
  ]);
  host.consolidationReports.set(record.id, record);
  pruneKnowledgeConsolidationReports(host.sqlite, host.consolidationReports, MAX_RETAINED_CONSOLIDATION_REPORTS);
  await host.save();
  return record;
}

/** Delete the oldest consolidation reports beyond `keep`. */
export function pruneKnowledgeConsolidationReports(
  sqlite: SQLiteStore,
  consolidationReports: Map<string, KnowledgeConsolidationReportRecord>,
  keep: number,
): number {
  const cap = Math.max(0, Math.trunc(keep));
  if (consolidationReports.size <= cap) return 0;
  const oldest = [...consolidationReports.values()]
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
    .slice(0, consolidationReports.size - cap);
  for (const record of oldest) {
    sqlite.run('DELETE FROM knowledge_consolidation_reports WHERE id = ?', [record.id]);
    consolidationReports.delete(record.id);
  }
  return oldest.length;
}
