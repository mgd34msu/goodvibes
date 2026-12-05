import { existsSync, readFileSync, rmSync } from 'node:fs';
import { noteCarriedForward } from '../state/carried-forward.js';
import { openRecordLog, type RecordLog } from '../state/record-log.js';
import { logger } from '../utils/logger.js';
import { isRecord } from '../utils/record-coerce.js';
import {
  approvalFromSnapshotFile,
  COMPACT_SLACK,
  decidedByPerson,
  decodeStoredApproval,
  encodeStoredApproval,
  failureText,
  isStoredOpenApproval,
  MAX_APPROVAL_RECORDS,
  TERMINAL_APPROVAL_STATUSES,
  withSettledWording,
} from './approval-broker-codec.js';
import type { SharedApprovalRecord } from './approval-broker-types.js';

/**
 * Drop the oldest settled approvals nobody decided once they exceed
 * MAX_APPROVAL_RECORDS, bounding the in-memory Map and the log. Open
 * approvals and approvals a person decided are never evicted.
 */
export function pruneTerminalApprovals(approvals: Map<string, SharedApprovalRecord>): void {
  const terminal: SharedApprovalRecord[] = [];
  for (const record of approvals.values()) {
    if (TERMINAL_APPROVAL_STATUSES.has(record.status) && !decidedByPerson(record)) terminal.push(record);
  }
  if (terminal.length <= MAX_APPROVAL_RECORDS) return;
  terminal.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
  for (const record of terminal.slice(MAX_APPROVAL_RECORDS)) {
    approvals.delete(record.id);
  }
}

/** One line per kept record: the newest line of every record the map holds (or is about to hold). */
export async function compactApprovalLog(
  log: RecordLog<Record<string, unknown>>,
  approvals: ReadonlyMap<string, SharedApprovalRecord>,
  pending: readonly SharedApprovalRecord[] = [],
): Promise<void> {
  const keep = new Map<string, number>();
  for (const record of approvals.values()) keep.set(record.id, record.sequence);
  for (const record of pending) keep.set(record.id, record.sequence);
  await log.compact((line) => typeof line['id'] === 'string' && keep.get(line['id']) === line['sequence']);
}

/**
 * 3.3.1 kept approvals in one snapshot file, `approvals.json` beside this
 * log. While that file is there, each of its records the log does not
 * already hold (by id) is appended in this version's form, each line synced,
 * and only then is the file removed.
 */
export function carryForwardApprovalSnapshotFile(
  log: RecordLog<Record<string, unknown>>,
  logPath: string,
  homeNode: () => string,
): void {
  const snapshotPath = logPath.endsWith('.jsonl') ? logPath.slice(0, -1) : null;
  if (!snapshotPath || !existsSync(snapshotPath)) return;
  let records: unknown[];
  try {
    const snapshot: unknown = JSON.parse(readFileSync(snapshotPath, 'utf8'));
    if (!isRecord(snapshot) || !Array.isArray(snapshot['approvals'])) throw new Error('it holds no approvals list');
    records = snapshot['approvals'] as unknown[];
  } catch (error) {
    logger.warn('Approvals saved by an earlier version could not be read and were left in place', { file: snapshotPath, error: failureText(error) });
    return;
  }
  const held = new Set<string>();
  for (const line of log.scan()) {
    if (typeof line['id'] === 'string') held.add(line['id']);
  }
  let carried = 0;
  for (const record of records) {
    const upgraded = approvalFromSnapshotFile(record, homeNode());
    if (!upgraded || (typeof upgraded['id'] === 'string' && held.has(upgraded['id']))) continue;
    log.append(upgraded);
    carried += 1;
  }
  rmSync(snapshotPath, { force: true });
  noteCarriedForward('approval', carried);
  logger.info('Approvals saved by an earlier version were carried into the approvals log', { from: snapshotPath, to: logPath, approvals: carried });
}

/**
 * Open and load the approvals JSONL log into `approvals`, compacting if
 * needed. A corrupt open ask stops the load; a corrupt finished record is
 * set aside with a warning.
 */
export async function loadApprovalLog(deps: {
  readonly existingLog: RecordLog<Record<string, unknown>> | null;
  readonly logPath: string;
  readonly storeFile: string;
  readonly homeNode: () => string;
  readonly approvals: Map<string, SharedApprovalRecord>;
}): Promise<RecordLog<Record<string, unknown>>> {
  deps.existingLog?.close();
  const log = openRecordLog<Record<string, unknown>>(deps.logPath, { fsync: 'each' });
  carryForwardApprovalSnapshotFile(log, deps.logPath, deps.homeNode);
  // The newest line of each id is its record.
  const newest = new Map<string, unknown>();
  let position = 0;
  for (const line of log.scan()) {
    position += 1;
    newest.set(typeof line['id'] === 'string' ? line['id'] : `at line ${position}`, line);
  }
  const stored = [...newest.values()];
  deps.approvals.clear();
  stored.forEach((value, index) => {
    let approval: SharedApprovalRecord;
    try {
      approval = decodeStoredApproval(value);
    } catch {
      const id = isRecord(value) && typeof value['id'] === 'string' ? value['id'] : `at position ${index}`;
      if (isStoredOpenApproval(value)) {
        throw new Error(`The waiting approval ${id} in ${deps.storeFile} cannot be read. Move the file aside, or remove that entry from it; no approval can be raised or answered until then.`);
      }
      logger.warn('A finished approval record cannot be read and was set aside', { file: deps.storeFile, approvalId: id });
      return;
    }
    deps.approvals.set(approval.id, withSettledWording(approval));
  });
  pruneTerminalApprovals(deps.approvals);
  // A log that grew far past what it keeps (settled records pruned, many lines per record) is compacted now.
  if (log.size > deps.approvals.size + COMPACT_SLACK) await compactApprovalLog(log, deps.approvals);
  return log;
}

/**
 * Append these records' lines, each one write and one sync, after any
 * deny-direction record a failed write left unsaved; then compact when the
 * log holds far more lines than records. Runs inside a write-queue unit.
 */
export async function appendApprovalRecords(deps: {
  readonly log: RecordLog<Record<string, unknown>> | null;
  readonly approvals: ReadonlyMap<string, SharedApprovalRecord>;
  readonly unsaved: Set<string>;
  readonly records: readonly SharedApprovalRecord[];
}): Promise<void> {
  const { log, approvals, unsaved, records } = deps;
  if (!log) throw new Error('The approvals log is not open.');
  for (const id of [...unsaved]) {
    const record = approvals.get(id);
    if (record && !records.some((entry) => entry.id === id)) log.append(encodeStoredApproval(record) as Record<string, unknown>);
    unsaved.delete(id);
  }
  for (const record of records) log.append(encodeStoredApproval(record) as Record<string, unknown>);
  if (log.size > approvals.size + records.length + COMPACT_SLACK) await compactApprovalLog(log, approvals, records);
}
