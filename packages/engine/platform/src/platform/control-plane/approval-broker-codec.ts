import { createHash, randomUUID } from 'node:crypto';
import type { AskPresentation } from '../permissions/ask-presentation.js';
import { isPermissionCategory, isPermissionRiskLevel } from '../permissions/types.js';
import { isRecord } from '../utils/record-coerce.js';
import type {
  SettledApprovalWording,
  SharedApprovalAuditRecord,
  SharedApprovalRecord,
  SharedApprovalStatus,
} from './approval-broker-types.js';
import { finishedApprovalOutcome, isSharedApprovalDisposition } from './approval-disposition.js';
import { isOpenApprovalStatus, type ApprovalActor, type ApprovalCause } from './approval-lifecycle.js';

/**
 * Settled approvals nobody decided (withdrawn, expired, or settled by a
 * remembered rule) kept in memory and on disk; the oldest past this leave.
 * An approval a person approved or denied is never dropped.
 */
export const MAX_APPROVAL_RECORDS = 500;
export const TERMINAL_APPROVAL_STATUSES = new Set<SharedApprovalStatus>(['approved', 'denied', 'cancelled', 'expired']);
/** The home node of a broker outside a daemon, whose records never leave its process. */
export const LOCAL_APPROVAL_NODE = 'local';
/** The broker's own moves (timer, signal, restart) are made by it, on its node. */
export const BROKER_ACTOR: ApprovalActor = { id: 'approval-broker', surface: 'service' };
/**
 * When the log holds this many lines more than the records it keeps, it is
 * compacted to one line per kept record (one temp file, one rename), inside
 * the write that crossed it.
 */
export const COMPACT_SLACK = 1_000;

const APPROVAL_AUDIT_ACTIONS = new Set<SharedApprovalAuditRecord['action']>([
  'created', 'claimed', 'approved', 'denied', 'cancelled', 'expired', 'updated',
]);
const APPROVAL_CAUSES = new Set<ApprovalCause>([
  'requester-left', 'requester-restarted', 'cancelled-by-actor', 'owner-decision-stale', 'deadline', 'deadline-while-down', 'remembered-rule',
]);

/** Who asks, from what a question records: the caller it names (`requestedBy`, an outside caller's attribution), or `own`. */
function askerOfRequest(metadata: Readonly<Record<string, unknown>> | undefined, attribution: SharedApprovalRecord['request']['attribution']): string {
  const requestedBy = metadata?.['requestedBy'];
  if (typeof requestedBy === 'string' && requestedBy) return `caller:${requestedBy}`;
  return attribution?.kind === 'outside-caller' && attribution.principalId ? `caller:${attribution.principalId}` : 'own';
}

function askerOf(record: SharedApprovalRecord): string {
  return askerOfRequest(record.metadata, record.request.attribution);
}

/**
 * The owner's list: the questions still open first, grouped by who asks, the owner's own programs' first (oldest first), then
 * one of each other caller's in turn (each caller's oldest first), so a flood from one caller never buries another's
 * question; then every settled one, newest first.
 */
export function sortApprovals(records: Iterable<SharedApprovalRecord>): SharedApprovalRecord[] {
  const all = [...records];
  const byAge = (a: SharedApprovalRecord, b: SharedApprovalRecord): number => a.createdAt - b.createdAt || a.id.localeCompare(b.id);
  const groups = new Map<string, SharedApprovalRecord[]>();
  for (const record of all.filter((one) => isOpenApprovalStatus(one.status)).sort(byAge)) {
    const asker = askerOf(record);
    groups.set(asker, [...(groups.get(asker) ?? []), record]);
  }
  const open: SharedApprovalRecord[] = [...(groups.get('own') ?? [])];
  groups.delete('own');
  const others = [...groups.values()];
  for (let at = 0; others.some((group) => at < group.length); at += 1) {
    for (const group of others) if (at < group.length) open.push(group[at]!);
  }
  const settled = all.filter((one) => !isOpenApprovalStatus(one.status)).sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
  return [...open, ...settled];
}

/** Approved or denied by a person (not by a remembered rule): kept for good. */
export function decidedByPerson(record: SharedApprovalRecord): boolean {
  return (record.status === 'approved' || record.status === 'denied') && record.cause !== 'remembered-rule';
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

function throwInvalidApprovalSnapshot(): never {
  throw new Error('Shared approval store snapshot is invalid.');
}

function validateOptionalString(value: unknown): void {
  if (value !== undefined && typeof value !== 'string') throwInvalidApprovalSnapshot();
}

function validateOptionalNumber(value: unknown): void {
  if (value !== undefined && !isFiniteNumber(value)) throwInvalidApprovalSnapshot();
}

function validatePermissionPromptRequestSnapshot(value: unknown): void {
  if (!isRecord(value)) throwInvalidApprovalSnapshot();
  const category = value['category'];
  if (
    typeof value['callId'] !== 'string'
    || typeof value['tool'] !== 'string'
    || !isRecord(value['args'])
    || !isPermissionCategory(category)
  ) {
    throwInvalidApprovalSnapshot();
  }
  const analysis = value['analysis'];
  if (!isRecord(analysis)) throwInvalidApprovalSnapshot();
  const riskLevel = analysis['riskLevel'];
  if (
    typeof analysis['classification'] !== 'string'
    || !isPermissionRiskLevel(riskLevel)
    || typeof analysis['summary'] !== 'string'
    || !isStringArray(analysis['reasons'])
  ) {
    throwInvalidApprovalSnapshot();
  }
  validateOptionalString(value['workingDirectory']);
  validateOptionalString(value['ownerOnly']);
  validateOptionalString(value['ownerOnlyBecause']);
}

function validateApprovalAuditRecord(value: unknown): void {
  if (!isRecord(value)) throwInvalidApprovalSnapshot();
  if (
    typeof value['id'] !== 'string'
    || typeof value['action'] !== 'string'
    || !APPROVAL_AUDIT_ACTIONS.has(value['action'] as SharedApprovalAuditRecord['action'])
    || typeof value['actor'] !== 'string'
    || !isFiniteNumber(value['createdAt'])
  ) {
    throwInvalidApprovalSnapshot();
  }
  validateOptionalString(value['actorSurface']);
  validateOptionalString(value['actorNode']);
  validateOptionalString(value['note']);
  validateOptionalString(value['relayRequestId']);
}

function validateRequester(value: unknown): void {
  if (!isRecord(value)) throwInvalidApprovalSnapshot();
  const kind = value['kind'];
  if (kind === 'in-process' || kind === 'record-reader') return;
  if (kind !== 'wire' || !Array.isArray(value['holds'])) throwInvalidApprovalSnapshot();
  for (const hold of value['holds'] as unknown[]) {
    if (!isRecord(hold) || typeof hold['id'] !== 'string') throwInvalidApprovalSnapshot();
    validateOptionalNumber(hold['releasedAt']);
    validateOptionalString(hold['process']);
  }
}

/** An open ask as stored: its waiter may still be watching it, so it must be readable. */
export function isStoredOpenApproval(value: unknown): boolean {
  return isRecord(value) && (value['status'] === 'pending' || value['status'] === 'claimed');
}

/**
 * Read one stored approval. A finished record stores only its disposition
 * (plus the verdict for `remembered`); its status and `approved` are derived
 * here by the one rule in approval-disposition.ts. A record without a
 * revision, home node or requester is not one this version wrote.
 */
export function decodeStoredApproval(value: unknown): SharedApprovalRecord {
  if (!isRecord(value)) throwInvalidApprovalSnapshot();
  if (
    typeof value['id'] !== 'string'
    || typeof value['callId'] !== 'string'
    || !isFiniteNumber(value['createdAt'])
    || !isFiniteNumber(value['updatedAt'])
    || !Number.isInteger(value['revision']) || (value['revision'] as number) < 1
    || !Number.isInteger(value['sequence']) || (value['sequence'] as number) < 1
    || typeof value['homeNode'] !== 'string' || value['homeNode'].length === 0
    || !isRecord(value['metadata'])
    || !Array.isArray(value['audit'])
  ) {
    throwInvalidApprovalSnapshot();
  }
  validatePermissionPromptRequestSnapshot(value['request']);
  validateRequester(value['requester']);
  validateOptionalString(value['sessionId']);
  validateOptionalString(value['routeId']);
  validateOptionalString(value['claimedBy']);
  validateOptionalNumber(value['claimedAt']);
  validateOptionalNumber(value['resolvedAt']);
  validateOptionalNumber(value['expiresAt']);
  validateOptionalString(value['resolvedBy']);
  if (value['cause'] !== undefined && !APPROVAL_CAUSES.has(value['cause'] as ApprovalCause)) throwInvalidApprovalSnapshot();
  if (value['requiresOwnerDecision'] !== undefined && value['requiresOwnerDecision'] !== true) throwInvalidApprovalSnapshot();
  for (const audit of value['audit']) validateApprovalAuditRecord(audit);
  const storedStatus = value['status'];
  const decision = value['decision'];
  if (decision === undefined) {
    if (storedStatus !== 'pending' && storedStatus !== 'claimed') throwInvalidApprovalSnapshot();
    return value as unknown as SharedApprovalRecord;
  }
  if (!isRecord(decision)) throwInvalidApprovalSnapshot();
  if (decision['remember'] !== undefined && typeof decision['remember'] !== 'boolean') throwInvalidApprovalSnapshot();
  const disposition = decision['disposition'];
  if (!isSharedApprovalDisposition(disposition)) throwInvalidApprovalSnapshot();
  if (disposition === 'amended' && (decision['remember'] === true || decision['rememberTier'] !== undefined)) throwInvalidApprovalSnapshot();
  const outcome = finishedApprovalOutcome(disposition, typeof decision['approved'] === 'boolean' ? decision['approved'] : undefined);
  if (!outcome) throwInvalidApprovalSnapshot();
  return { ...value, status: outcome.status, decision: { ...decision, approved: outcome.approved } } as unknown as SharedApprovalRecord;
}

/**
 * A record of the snapshot file 3.3.1 kept (`approvals.json`, `{ approvals: [...] }`),
 * in the form this version stores.
 */
export function approvalFromSnapshotFile(value: unknown, homeNode: string): Record<string, unknown> | null {
  if (!isRecord(value) || typeof value['id'] !== 'string') return null;
  const metadata = value['metadata'];
  const upgraded: Record<string, unknown> = {
    ...value,
    revision: 1,
    sequence: 1,
    homeNode,
    requester: isRecord(metadata) && metadata['raisedVia'] === 'approvals.raise' ? { kind: 'wire', holds: [] } : { kind: 'in-process' },
  };
  const decision = value['decision'];
  const status = value['status'];
  if (isRecord(decision) && decision['disposition'] === undefined && typeof status === 'string'
    && TERMINAL_APPROVAL_STATUSES.has(status as SharedApprovalStatus)) {
    upgraded['decision'] = { ...decision, disposition: status };
  }
  return upgraded;
}

export function isSettledWording(value: unknown): value is SettledApprovalWording {
  return isRecord(value) && typeof value['title'] === 'string' && typeof value['question'] === 'string';
}

/** The fields of an ask's presentation a settled record's kept words replace; what was not kept is left out, not rebuilt. */
export function settledPresentation(wording: SettledApprovalWording): Pick<AskPresentation, 'title' | 'question' | 'subject' | 'consequence'> {
  return {
    title: wording.title,
    question: wording.question,
    subject: wording.subject,
    consequence: wording.consequence === undefined ? undefined : { text: wording.consequence, withPlace: wording.consequence, tone: 'plain' },
  };
}

/** Words for a settled ask whose own words were not kept (settled by 3.3.1, or before words were kept): what happened, and when. */
export function unwordedSettlement(status: SharedApprovalStatus, at: number): SettledApprovalWording {
  const day = new Date(at).toISOString().slice(0, 10);
  const what = status === 'approved' ? `A request you approved on ${day}`
    : status === 'denied' ? `A request you refused on ${day}`
      : status === 'expired' ? `A request that expired unanswered on ${day}` : `A request that was withdrawn on ${day}`;
  return { title: what, question: what };
}

/** A settled record read without kept words gets the words that say what happened; an open one is worded live. */
export function withSettledWording(record: SharedApprovalRecord): SharedApprovalRecord {
  if (isOpenApprovalStatus(record.status) || isSettledWording(record.metadata['wording'])) return record;
  return { ...record, metadata: { ...record.metadata, wording: unwordedSettlement(record.status, record.resolvedAt ?? record.updatedAt) } };
}

function argumentsDigest(args: unknown): string {
  return `sha256:${createHash('sha256').update(stableJson(args)).digest('hex')}`;
}

/** The stored form of each finished record, built once per record object (records are replaced, never mutated). */
const storedFinishedRecords = new WeakMap<SharedApprovalRecord, Record<string, unknown>>();

/**
 * What goes on disk. An open ask keeps everything; a finished one keeps the
 * tool name, the summary and a digest of the arguments instead of the arguments
 * themselves, and only its disposition in place of status and verdict.
 */
export function encodeStoredApproval(record: SharedApprovalRecord): SharedApprovalRecord | Record<string, unknown> {
  if (!TERMINAL_APPROVAL_STATUSES.has(record.status) || record.decision === undefined) return record;
  const cached = storedFinishedRecords.get(record);
  if (cached) return cached;
  const { status: _status, decision, request, metadata, ...rest } = record;
  const { approved, modifiedArgs, disposition, ...decisionRest } = decision;
  const stored: Record<string, unknown> = {
    ...rest,
    request: { ...request, args: {} },
    metadata: {
      ...metadata,
      argumentsDigest: typeof metadata['argumentsDigest'] === 'string' ? metadata['argumentsDigest'] : argumentsDigest(request.args),
      ...(modifiedArgs !== undefined ? { modifiedArgumentsDigest: argumentsDigest(modifiedArgs) } : {}),
    },
    decision: disposition === 'remembered' ? { ...decisionRest, approved, disposition } : { ...decisionRest, disposition },
  };
  storedFinishedRecords.set(record, stored);
  return stored;
}

/** `args` with `kept` written as `now` in every text value, at the top and one level down (display words only). */
export function renamedIn(args: Record<string, unknown>, kept: string, now: string): Record<string, unknown> {
  const swap = (value: unknown): unknown => typeof value === 'string' ? value.split(kept).join(now) : value;
  return Object.fromEntries(Object.entries(args).map(([key, value]) => [key, isRecord(value)
    ? Object.fromEntries(Object.entries(value).map(([inner, text]) => [inner, swap(text)])) : swap(value)]));
}

export function failureText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function buildAudit(action: SharedApprovalAuditRecord['action'], actor: string, actorSurface?: string, note?: string, actorNode?: string): SharedApprovalAuditRecord {
  return {
    id: `apra-${randomUUID().slice(0, 8)}`,
    action,
    actor,
    actorSurface,
    ...(actorNode !== undefined ? { actorNode } : {}),
    createdAt: Date.now(),
    ...(note ? { note } : {}),
  };
}

/** The record with the request id of the relayed action on the audit entry that action just wrote (the last one). */
export function withRelayRequestId(record: SharedApprovalRecord, relayRequestId: string): SharedApprovalRecord {
  const last = record.audit[record.audit.length - 1];
  if (!last) return record;
  return { ...record, audit: [...record.audit.slice(0, -1), { ...last, relayRequestId }] };
}

/** Deterministic JSON for coalescing, object keys sorted at every level. */
export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/**
 * Identical concurrent asks coalesce on this key: one prompt answers all. Two
 * asks are the same only in the same session AND the same project: an answer
 * in one project never settles an ask in another.
 */
export function approvalCoalesceKey(sessionId: string | undefined, tool: string, args: Record<string, unknown>, workingDirectory?: string | undefined): string {
  return `${sessionId ?? ''}|${workingDirectory ?? ''}|${tool}|${stableJson(args)}`;
}

/** The log at `storePath` (`approvals.jsonl`); a `.json` name is read as the `.jsonl` beside it. */
export function approvalLogPath(storePath: string): string {
  return storePath.endsWith('.jsonl') ? storePath : storePath.endsWith('.json') ? `${storePath}l` : `${storePath}.jsonl`;
}

export function denyDirection(status: SharedApprovalStatus): boolean {
  return status === 'denied' || status === 'cancelled' || status === 'expired';
}

export function actorOf(input: { readonly actor: string; readonly actorSurface?: string | undefined; readonly actorNode?: string | undefined }): ApprovalActor {
  return { id: input.actor, surface: input.actorSurface ?? 'web', ...(input.actorNode !== undefined ? { node: input.actorNode } : {}) };
}

/**
 * Whether a record was raised over the wire (`approvals.raise`): by the broker's own requester kind, or the mark the
 * route writes (a record kept from before requester kinds).
 */
export function raisedOverWire(record: SharedApprovalRecord): boolean {
  return record.requester?.kind === 'wire' || record.metadata['raisedVia'] === 'approvals.raise';
}

/** The `presentation` field of a frame or row, when there are words. */
export function withPresentation(presentation: AskPresentation | undefined): { readonly presentation?: AskPresentation } {
  return presentation ? { presentation } : {};
}
