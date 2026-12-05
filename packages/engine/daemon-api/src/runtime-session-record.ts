import { isJsonRecord } from './route-helpers.js';
import type { SessionKind } from './runtime-route-types.js';

export type SharedSessionKind = SessionKind;

export type SharedSessionRecordResponse = {
  readonly id: string;
  /** A known kind, or any other string a newer producer registered (a read never blanks a record over its kind). */
  readonly kind?: SharedSessionKind | (string & {}) | undefined;
  readonly project?: string | undefined;
  readonly title?: string | undefined;
  readonly status?: 'active' | 'closed' | undefined;
  readonly createdAt?: number | undefined;
  readonly updatedAt?: number | undefined;
  readonly lastMessageAt?: number | undefined;
  readonly closedAt?: number | undefined;
  readonly lastActivityAt?: number | undefined;
  readonly messageCount?: number | undefined;
  readonly retainedMessageCount?: number | undefined; // retained bodies when < messageCount
  readonly channelPermissionMode?: string | undefined;
  readonly channelPermissionModeRevision?: number | undefined;
  /** Inputs queued or delivered and not yet ended, as the session broker counts them. */
  readonly pendingInputCount?: number | undefined;
  readonly routeIds: readonly string[];
  readonly surfaceKinds: readonly string[];
  readonly participants: readonly SharedSessionParticipantResponse[];
  readonly activeAgentId?: string | undefined;
  readonly lastAgentId?: string | undefined;
  /** The model the latest agent runs on (asked for at spawn) or ran on (once it ended). */
  readonly lastAgentModel?: string | undefined;
  readonly lastError?: string | undefined;
  readonly metadata: Record<string, unknown>;
};

type SharedSessionParticipantResponse = {
  readonly surfaceKind: string;
  readonly surfaceId: string;
  readonly externalId?: string | undefined;
  readonly userId?: string | undefined;
  readonly displayName?: string | undefined;
  readonly routeId?: string | undefined;
  readonly lastSeenAt: number;
};

const SHARED_SESSION_STATUSES = new Set<SharedSessionRecordResponse['status']>(['active', 'closed']);

/**
 * The wire form of a session record. Every value comes from the record the
 * broker holds; a field the record lacks is left out rather than filled with a
 * plausible guess, so a damaged record never reads as a fresh active session.
 * `options` are used only when the record itself has no value for that field.
 */
export function toSharedSessionRecordResponse(
  sessionId: string,
  session: unknown,
  options: {
    readonly status?: SharedSessionRecordResponse['status'] | undefined;
    readonly messageCount?: number | undefined;
  } = {},
): SharedSessionRecordResponse {
  const record = isJsonRecord(session) ? session : {};
  const id = readNonEmptyString(record.id) ?? sessionId;
  const createdAt = readFiniteNumber(record.createdAt);
  const updatedAt = readFiniteNumber(record.updatedAt);
  const lastMessageAt = readFiniteNumber(record.lastMessageAt);
  const closedAt = readFiniteNumber(record.closedAt);
  const lastActivityAt = readFiniteNumber(record.lastActivityAt);
  const kind = readNonEmptyString(record.kind);
  const project = readNonEmptyString(record.project);
  const title = readNonEmptyString(record.title);
  const status = readSessionStatus(record.status) ?? options.status;
  const activeAgentId = readNonEmptyString(record.activeAgentId);
  const lastAgentId = readNonEmptyString(record.lastAgentId);
  const lastAgentModel = readNonEmptyString(record.lastAgentModel);
  const lastError = readNonEmptyString(record.lastError);
  const messageCount = readFiniteNumber(record.messageCount) ?? options.messageCount;
  const pendingInputCount = readFiniteNumber(record.pendingInputCount);
  const retained = readFiniteNumber(record.retainedMessageCount);
  const permissionMode = readNonEmptyString(record.channelPermissionMode);
  const permissionRevision = readFiniteNumber(record.channelPermissionModeRevision);
  return {
    id,
    ...(kind ? { kind } : {}),
    ...(project ? { project } : {}),
    ...(title ? { title } : {}),
    ...(status ? { status } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
    ...(lastMessageAt !== undefined ? { lastMessageAt } : {}),
    ...(closedAt !== undefined ? { closedAt } : {}),
    ...(lastActivityAt !== undefined ? { lastActivityAt } : {}),
    ...(messageCount !== undefined ? { messageCount } : {}),
    ...(retained !== undefined && messageCount !== undefined && retained < messageCount ? { retainedMessageCount: retained } : {}),
    ...(permissionMode ? { channelPermissionMode: permissionMode } : {}),
    ...(permissionRevision !== undefined && Number.isInteger(permissionRevision) && permissionRevision >= 0 ? { channelPermissionModeRevision: permissionRevision } : {}),
    ...(pendingInputCount !== undefined ? { pendingInputCount } : {}),
    routeIds: readStringArray(record.routeIds),
    surfaceKinds: readStringArray(record.surfaceKinds),
    participants: readParticipants(record.participants),
    ...(activeAgentId ? { activeAgentId } : {}),
    ...(lastAgentId ? { lastAgentId } : {}),
    ...(lastAgentModel ? { lastAgentModel } : {}),
    ...(lastError ? { lastError } : {}),
    metadata: isJsonRecord(record.metadata) ? withoutRegistrant(record.metadata) : {},
  };
}

/**
 * A session's metadata as it leaves the daemon: without the principal that registered it (`registeredBy`, kept only
 * for the daemon's own asker checks): a caller that may list sessions does not learn which credential made each.
 */
export function withoutRegistrant(metadata: Record<string, unknown>): Record<string, unknown> {
  if (!Object.hasOwn(metadata, 'registeredBy')) return metadata;
  const { registeredBy: _kept, ...rest } = metadata;
  return rest;
}

function readSessionStatus(value: unknown): SharedSessionRecordResponse['status'] | undefined {
  return typeof value === 'string' && SHARED_SESSION_STATUSES.has(value as SharedSessionRecordResponse['status'])
    ? value as SharedSessionRecordResponse['status']
    : undefined;
}

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

function readFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0);
}

function readParticipants(value: unknown): SharedSessionParticipantResponse[] {
  if (!Array.isArray(value)) return [];
  const output: SharedSessionParticipantResponse[] = [];
  for (const entry of value) {
    if (!isJsonRecord(entry)) continue;
    const surfaceKind = readNonEmptyString(entry.surfaceKind);
    const surfaceId = readNonEmptyString(entry.surfaceId);
    const lastSeenAt = readFiniteNumber(entry.lastSeenAt);
    if (!surfaceKind || !surfaceId || lastSeenAt === undefined) continue;
    const externalId = readNonEmptyString(entry.externalId);
    const userId = readNonEmptyString(entry.userId);
    const displayName = readNonEmptyString(entry.displayName);
    const routeId = readNonEmptyString(entry.routeId);
    output.push({
      surfaceKind,
      surfaceId,
      ...(externalId ? { externalId } : {}),
      ...(userId ? { userId } : {}),
      ...(displayName ? { displayName } : {}),
      ...(routeId ? { routeId } : {}),
      lastSeenAt,
    });
  }
  return output;
}
