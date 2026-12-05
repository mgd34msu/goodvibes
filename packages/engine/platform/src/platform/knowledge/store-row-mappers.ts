import {
  knowledgeClockNumber,
  knowledgeNodeMetadataView,
  knowledgeSourceMetadataView,
  retainKnowledgeRepresentation,
} from './store-record-representation.js';
import type {
  KnowledgeConsolidationCandidateRecord,
  KnowledgeConsolidationCandidateType,
  KnowledgeConsolidationReportRecord,
  KnowledgeConsolidationStatus,
  KnowledgeEdgeRecord,
  KnowledgeExtractionFormat,
  KnowledgeExtractionRecord,
  KnowledgeIssueRecord,
  KnowledgeIssueSeverity,
  KnowledgeJobRunRecord,
  KnowledgeJobStatus,
  KnowledgeNodeRecord,
  KnowledgeNodeRevisionChangeKind,
  KnowledgeNodeRevisionRecord,
  KnowledgeNodeStatus,
  KnowledgeReferenceKind,
  KnowledgeRefinementTaskPriority,
  KnowledgeRefinementTaskRecord,
  KnowledgeRefinementTaskState,
  KnowledgeRefinementTaskTrigger,
  KnowledgeSemanticEnrichmentStateRecord,
  KnowledgeSourceRecord,
  KnowledgeSourceStatus,
  KnowledgeUsageKind,
  KnowledgeUsageRecord,
  KnowledgeUsageTargetKind,
} from './types.js';

export function stableText(value: string | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function uniq(values: readonly string[] | undefined): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values ?? []) {
    const trimmed = value.trim();
    if (!trimmed) continue;
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

export function parseJsonValue<T>(value: unknown, fallback: T): T {
  if (typeof value !== 'string') return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

export function rowObject(columns: string[], values: unknown[]): Record<string, unknown> {
  return Object.fromEntries(columns.map((column, index) => [column, values[index]!]));
}

export function mapSourceRow(columns: string[], values: unknown[]): KnowledgeSourceRecord {
  const row = rowObject(columns, values);
  const record = {
    id: String(row.id),
    connectorId: String(row.connector_id),
    sourceType: String(row.source_type) as KnowledgeSourceRecord['sourceType'],
    ...(stableText(row.title as string | undefined) ? { title: String(row.title) } : {}),
    ...(stableText(row.source_uri as string | undefined) ? { sourceUri: String(row.source_uri) } : {}),
    ...(stableText(row.canonical_uri as string | undefined) ? { canonicalUri: String(row.canonical_uri) } : {}),
    ...(stableText(row.summary as string | undefined) ? { summary: String(row.summary) } : {}),
    ...(stableText(row.description as string | undefined) ? { description: String(row.description) } : {}),
    tags: parseJsonValue<string[]>(row.tags, []),
    ...(stableText(row.folder_path as string | undefined) ? { folderPath: String(row.folder_path) } : {}),
    status: String(row.status) as KnowledgeSourceStatus,
    ...(stableText(row.artifact_id as string | undefined) ? { artifactId: String(row.artifact_id) } : {}),
    ...(stableText(row.content_hash as string | undefined) ? { contentHash: String(row.content_hash) } : {}),
    ...(row.last_crawled_at !== null && row.last_crawled_at !== undefined ? { lastCrawledAt: knowledgeClockNumber(row.last_crawled_at) } : {}),
    ...(stableText(row.crawl_error as string | undefined) ? { crawlError: String(row.crawl_error) } : {}),
    ...(stableText(row.session_id as string | undefined) ? { sessionId: String(row.session_id) } : {}),
    metadata: knowledgeSourceMetadataView(parseJsonValue<Record<string, unknown>>(row.metadata, {})),
    createdAt: knowledgeClockNumber(row.created_at),
    updatedAt: knowledgeClockNumber(row.updated_at),
  };
  return retainKnowledgeRepresentation(record, { ...record, metadata: parseJsonValue<Record<string, unknown>>(row.metadata, {}), createdAt: row.created_at, updatedAt: row.updated_at, ...(row.last_crawled_at !== null && row.last_crawled_at !== undefined ? { lastCrawledAt: row.last_crawled_at } : {}) });
}

export function mapNodeRow(columns: string[], values: unknown[]): KnowledgeNodeRecord {
  const row = rowObject(columns, values);
  const record = {
    id: String(row.id),
    kind: String(row.kind) as KnowledgeNodeRecord['kind'],
    slug: String(row.slug),
    title: String(row.title),
    ...(stableText(row.summary as string | undefined) ? { summary: String(row.summary) } : {}),
    aliases: parseJsonValue<string[]>(row.aliases, []),
    status: String(row.status) as KnowledgeNodeStatus,
    confidence: Number(row.confidence),
    ...(stableText(row.source_id as string | undefined) ? { sourceId: String(row.source_id) } : {}),
    metadata: knowledgeNodeMetadataView(parseJsonValue<Record<string, unknown>>(row.metadata, {})),
    createdAt: knowledgeClockNumber(row.created_at),
    updatedAt: knowledgeClockNumber(row.updated_at),
  };
  return retainKnowledgeRepresentation(record, { ...record, metadata: parseJsonValue<Record<string, unknown>>(row.metadata, {}), createdAt: row.created_at, updatedAt: row.updated_at });
}

export function mapEdgeRow(columns: string[], values: unknown[]): KnowledgeEdgeRecord {
  const row = rowObject(columns, values);
  return {
    id: String(row.id),
    fromKind: String(row.from_kind) as KnowledgeReferenceKind,
    fromId: String(row.from_id),
    toKind: String(row.to_kind) as KnowledgeReferenceKind,
    toId: String(row.to_id),
    relation: String(row.relation),
    weight: Number(row.weight),
    metadata: parseJsonValue<Record<string, unknown>>(row.metadata, {}),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function mapIssueRow(columns: string[], values: unknown[]): KnowledgeIssueRecord {
  const row = rowObject(columns, values);
  return {
    id: String(row.id),
    severity: String(row.severity) as KnowledgeIssueSeverity,
    code: String(row.code),
    message: String(row.message),
    status: String(row.status) as KnowledgeIssueRecord['status'],
    ...(stableText(row.source_id as string | undefined) ? { sourceId: String(row.source_id) } : {}),
    ...(stableText(row.node_id as string | undefined) ? { nodeId: String(row.node_id) } : {}),
    metadata: parseJsonValue<Record<string, unknown>>(row.metadata, {}),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function mapExtractionRow(columns: string[], values: unknown[]): KnowledgeExtractionRecord {
  const row = rowObject(columns, values);
  const record = {
    id: String(row.id),
    sourceId: String(row.source_id),
    ...(stableText(row.artifact_id as string | undefined) ? { artifactId: String(row.artifact_id) } : {}),
    extractorId: String(row.extractor_id),
    format: String(row.format) as KnowledgeExtractionFormat,
    ...(stableText(row.title as string | undefined) ? { title: String(row.title) } : {}),
    ...(stableText(row.summary as string | undefined) ? { summary: String(row.summary) } : {}),
    ...(stableText(row.excerpt as string | undefined) ? { excerpt: String(row.excerpt) } : {}),
    sections: parseJsonValue<string[]>(row.sections, []),
    links: parseJsonValue<string[]>(row.links, []),
    estimatedTokens: Number(row.estimated_tokens),
    structure: parseJsonValue<Record<string, unknown>>(row.structure, {}),
    metadata: parseJsonValue<Record<string, unknown>>(row.metadata, {}),
    createdAt: knowledgeClockNumber(row.created_at),
    updatedAt: knowledgeClockNumber(row.updated_at),
  };
  return retainKnowledgeRepresentation(record, { ...record, metadata: parseJsonValue<Record<string, unknown>>(row.metadata, {}), createdAt: row.created_at, updatedAt: row.updated_at });
}

export function mapJobRunRow(columns: string[], values: unknown[]): KnowledgeJobRunRecord {
  const row = rowObject(columns, values);
  return {
    id: String(row.id),
    jobId: String(row.job_id),
    status: String(row.status) as KnowledgeJobStatus,
    mode: String(row.mode) as KnowledgeJobRunRecord['mode'],
    requestedAt: Number(row.requested_at),
    ...(typeof row.started_at === 'number' ? { startedAt: Number(row.started_at) } : {}),
    ...(typeof row.completed_at === 'number' ? { completedAt: Number(row.completed_at) } : {}),
    ...(stableText(row.error as string | undefined) ? { error: String(row.error) } : {}),
    result: parseJsonValue<Record<string, unknown>>(row.result, {}),
    metadata: parseJsonValue<Record<string, unknown>>(row.metadata, {}),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function mapRefinementTaskRow(columns: string[], values: unknown[]): KnowledgeRefinementTaskRecord {
  const row = rowObject(columns, values);
  const metadata = parseJsonValue<Record<string, unknown>>(row.metadata, {});
  const nextRepairAttemptAt = typeof metadata.nextRepairAttemptAt === 'number' && Number.isFinite(metadata.nextRepairAttemptAt)
    ? metadata.nextRepairAttemptAt
    : undefined;
  const acceptedSourceIds = readStringArray(metadata.acceptedSourceIds);
  const ingestedSourceIds = readStringArray(metadata.ingestedSourceIds);
  const rejectedSourceUrls = readStringArray(metadata.rejectedSourceUrls);
  const promotedFactCount = readFiniteNumber(metadata.promotedFactCount);
  const sourceAssessments = readSourceAssessments(metadata.sourceAssessments);
  return {
    id: String(row.id),
    spaceId: String(row.space_id),
    ...(stableText(row.subject_kind as string | undefined) ? { subjectKind: String(row.subject_kind) as KnowledgeUsageTargetKind } : {}),
    ...(stableText(row.subject_id as string | undefined) ? { subjectId: String(row.subject_id) } : {}),
    ...(stableText(row.subject_title as string | undefined) ? { subjectTitle: String(row.subject_title) } : {}),
    ...(stableText(row.subject_type as string | undefined) ? { subjectType: String(row.subject_type) } : {}),
    ...(stableText(row.gap_id as string | undefined) ? { gapId: String(row.gap_id) } : {}),
    ...(stableText(row.issue_id as string | undefined) ? { issueId: String(row.issue_id) } : {}),
    state: String(row.state) as KnowledgeRefinementTaskState,
    priority: String(row.priority) as KnowledgeRefinementTaskPriority,
    trigger: String(row.trigger) as KnowledgeRefinementTaskTrigger,
    budget: parseJsonValue<Record<string, number>>(row.budget, {}),
    attemptCount: Number(row.attempt_count),
    ...(stableText(row.blocked_reason as string | undefined) ? { blockedReason: String(row.blocked_reason) } : {}),
    ...(typeof nextRepairAttemptAt === 'number' ? { nextRepairAttemptAt } : {}),
    ...(acceptedSourceIds.length > 0 ? { acceptedSourceIds } : {}),
    ...(ingestedSourceIds.length > 0 ? { ingestedSourceIds } : {}),
    ...(rejectedSourceUrls.length > 0 ? { rejectedSourceUrls } : {}),
    ...(typeof promotedFactCount === 'number' ? { promotedFactCount } : {}),
    ...(sourceAssessments && sourceAssessments.length > 0 ? { sourceAssessments } : {}),
    trace: parseJsonValue<KnowledgeRefinementTaskRecord['trace']>(row.trace, []),
    metadata,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function readFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0);
}

function readSourceAssessments(value: unknown): KnowledgeRefinementTaskRecord['sourceAssessments'] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is NonNullable<KnowledgeRefinementTaskRecord['sourceAssessments']>[number] => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
    const record = entry as Record<string, unknown>;
    return typeof record.url === 'string'
      && typeof record.accepted === 'boolean'
      && typeof record.confidence === 'number'
      && Array.isArray(record.reasons);
  });
}

export function mapUsageRow(columns: string[], values: unknown[]): KnowledgeUsageRecord {
  const row = rowObject(columns, values);
  return {
    id: String(row.id),
    targetKind: String(row.target_kind) as KnowledgeUsageTargetKind,
    targetId: String(row.target_id),
    usageKind: String(row.usage_kind) as KnowledgeUsageKind,
    ...(stableText(row.task as string | undefined) ? { task: String(row.task) } : {}),
    ...(stableText(row.session_id as string | undefined) ? { sessionId: String(row.session_id) } : {}),
    ...(typeof row.score === 'number' ? { score: Number(row.score) } : {}),
    metadata: parseJsonValue<Record<string, unknown>>(row.metadata, {}),
    createdAt: Number(row.created_at),
  };
}

export function mapCandidateRow(columns: string[], values: unknown[]): KnowledgeConsolidationCandidateRecord {
  const row = rowObject(columns, values);
  return {
    id: String(row.id),
    candidateType: String(row.candidate_type) as KnowledgeConsolidationCandidateType,
    status: String(row.status) as KnowledgeConsolidationStatus,
    subjectKind: String(row.subject_kind) as KnowledgeUsageTargetKind,
    subjectId: String(row.subject_id),
    title: String(row.title),
    ...(stableText(row.summary as string | undefined) ? { summary: String(row.summary) } : {}),
    score: Number(row.score),
    evidence: parseJsonValue<string[]>(row.evidence, []),
    ...(stableText(row.suggested_memory_class as string | undefined) ? { suggestedMemoryClass: String(row.suggested_memory_class) } : {}),
    ...(stableText(row.suggested_scope as string | undefined) ? { suggestedScope: String(row.suggested_scope) } : {}),
    ...(typeof row.decided_at === 'number' ? { decidedAt: Number(row.decided_at) } : {}),
    ...(stableText(row.decided_by as string | undefined) ? { decidedBy: String(row.decided_by) } : {}),
    metadata: parseJsonValue<Record<string, unknown>>(row.metadata, {}),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function mapReportRow(columns: string[], values: unknown[]): KnowledgeConsolidationReportRecord {
  const row = rowObject(columns, values);
  return {
    id: String(row.id),
    kind: String(row.kind) as KnowledgeConsolidationReportRecord['kind'],
    title: String(row.title),
    summary: String(row.summary),
    highlights: parseJsonValue<string[]>(row.highlights, []),
    metrics: parseJsonValue<Record<string, number>>(row.metrics, {}),
    metadata: parseJsonValue<Record<string, unknown>>(row.metadata, {}),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function mapNodeRevisionRow(columns: string[], values: unknown[]): KnowledgeNodeRevisionRecord {
  const row = rowObject(columns, values);
  const record = {
    id: String(row.id),
    nodeId: String(row.node_id),
    revision: Number(row.revision),
    changeKind: String(row.change_kind) as KnowledgeNodeRevisionChangeKind,
    changedFields: parseJsonValue<string[]>(row.changed_fields, []),
    kind: String(row.kind) as KnowledgeNodeRecord['kind'],
    slug: String(row.slug),
    title: String(row.title),
    ...(stableText(row.summary as string | undefined) ? { summary: String(row.summary) } : {}),
    aliases: parseJsonValue<string[]>(row.aliases, []),
    status: String(row.status) as KnowledgeNodeStatus,
    confidence: Number(row.confidence),
    ...(stableText(row.source_id as string | undefined) ? { sourceId: String(row.source_id) } : {}),
    metadata: knowledgeNodeMetadataView(parseJsonValue<Record<string, unknown>>(row.metadata, {})),
    nodeCreatedAt: knowledgeClockNumber(row.node_created_at),
    nodeUpdatedAt: knowledgeClockNumber(row.node_updated_at),
    recordedAt: knowledgeClockNumber(row.recorded_at),
  };
  return retainKnowledgeRepresentation(record, { ...record, metadata: parseJsonValue<Record<string, unknown>>(row.metadata, {}), nodeCreatedAt: row.node_created_at, nodeUpdatedAt: row.node_updated_at, recordedAt: row.recorded_at });
}

export function mapSemanticEnrichmentStateRow(columns: string[], values: unknown[]): KnowledgeSemanticEnrichmentStateRecord {
  const row = rowObject(columns, values);
  return {
    sourceId: String(row.source_id),
    ...(stableText(row.text_hash as string | undefined) ? { textHash: String(row.text_hash) } : {}),
    ...(typeof row.enriched_at === 'number' ? { enrichedAt: Number(row.enriched_at) } : {}),
    metadata: parseJsonValue<Record<string, unknown>>(row.metadata, {}),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}
