import { ApprovalRecordSchema, type ApprovalRecord } from '@goodvibes/contracts';

/** The fields of an approval card that are stored together in `approvals.extra_json`. */
const EXTRA_FIELDS = [
  'networkIsolated',
  'networkIsolationUnavailable',
  'detectedDestinations',
  'deletes',
  'covers',
  'askedBy',
  'reason',
  'needsDecisionModel',
  'takesWhy',
  'folder',
  'detailKind',
  'change',
  'scopes',
  'scope',
  'questions',
] as const;

export type ApprovalExtra = Partial<Pick<ApprovalRecord, (typeof EXTRA_FIELDS)[number]>>;

export function approvalExtraJson(record: ApprovalRecord): string | null {
  const extra: Record<string, unknown> = {};
  for (const key of EXTRA_FIELDS) {
    if (record[key] !== undefined) extra[key] = record[key];
  }
  return Object.keys(extra).length > 0 ? JSON.stringify(extra) : null;
}

/** The stored fields that still parse; nothing for NULL or broken JSON. */
export function readApprovalExtra(json: string | null): ApprovalExtra {
  if (!json) return {};
  let stored: unknown;
  try {
    stored = JSON.parse(json) as unknown;
  } catch {
    return {};
  }
  if (typeof stored !== 'object' || stored === null) return {};
  const out: Record<string, unknown> = {};
  for (const key of EXTRA_FIELDS) {
    const value = (stored as Record<string, unknown>)[key];
    if (value === undefined) continue;
    const parsed = ApprovalRecordSchema.shape[key].safeParse(value);
    if (parsed.success) out[key] = parsed.data;
  }
  return out as ApprovalExtra;
}
