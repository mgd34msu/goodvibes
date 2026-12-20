import type { DriverId, FleetNodeRecord } from '@goodvibes/contracts';

export type ProcessState =
  | 'running'
  | 'idle'
  | 'queued'
  | 'paused'
  | 'awaiting-approval'
  | 'interrupted'
  | 'killed'
  | 'done'
  | 'error';

export type FleetControlVerb = 'interrupt' | 'kill' | 'pause' | 'resume' | 'steer';

export type ProcessAttentionReason = 'approval' | 'input' | 'pick' | 'conflict';

export interface ProcessAttention {
  readonly reason: ProcessAttentionReason;
  readonly detail?: string | undefined;
  readonly at: number;
}

export interface ProcessUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly reasoningTokens?: number | undefined;
  readonly llmCallCount: number;
  readonly turnCount: number;
  readonly toolCallCount: number;
}

export type ProcessCostState = 'priced' | 'unpriced' | 'estimated';
export type ProcessCostSource = 'user' | 'provider' | 'catalog' | 'mixed';

export interface ProcessActivity {
  readonly kind: 'tool' | 'output-line' | 'phase';
  readonly text: string;
  readonly toolName?: string | undefined;
  readonly at: number;
}

export interface ProcessCapabilities {
  readonly interruptible: boolean;
  readonly killable: boolean;
  readonly pausable: boolean;
  readonly resumable: boolean;
  readonly steerable: boolean;
}

export interface ProcessControlFailure {
  readonly verb: FleetControlVerb;
  readonly message: string;
  readonly at: number;
}

export interface FleetProcessNode extends FleetNodeRecord {
  readonly state: ProcessState;
  readonly capabilities: ProcessCapabilities;
  readonly needsAttention?: ProcessAttention | undefined;
  readonly usage?: ProcessUsage | undefined;
  readonly costState: ProcessCostState;
  readonly costUsd: number | null;
  readonly costSource?: ProcessCostSource | undefined;
  readonly activity?: ProcessActivity | undefined;
  readonly controlFailure?: ProcessControlFailure | undefined;
  readonly observedPid?: number | undefined;
}

export interface ObservedExternalProcess {
  readonly pid: number;
  readonly driverId: DriverId;
  readonly command: string;
  readonly label: string;
}

export interface FleetRemoteControlPayload {
  readonly text?: string | undefined;
}

export type FleetRemoteControlHandler = (
  node: FleetProcessNode,
  verb: FleetControlVerb,
  payload?: FleetRemoteControlPayload,
) => Promise<boolean>;

export type FleetPrincipalRole =
  | 'owner'
  | 'admin'
  | 'user'
  | 'guest'
  | 'viewer'
  | 'participant'
  | 'editor'
  | 'view'
  | 'comment'
  | 'participate';

export interface FleetReadFilterOptions {
  /** True for peer links: hides host `/proc` observed processes (`obs_*`), background services (`svc_*`), external harnesses, and nodes without a session binding. */
  readonly isPeer?: boolean | undefined;
  /** True for non-admin / restricted principals (non-admin paired devices, peers, session-scoped continuation tokens, guests, non-owner users): hides host-global processes/services (`obs_*`, `svc_*`, `isBackgroundService`, `external-harness`, `background-service`) and strips `observedPid`. */
  readonly hideHostProcesses?: boolean | undefined;
  /** True for non-admin / restricted principals (non-admin paired devices, peers, session-scoped continuation tokens, guests, non-owner users): strips pending owner approval attention details. */
  readonly hideApprovalDetails?: boolean | undefined;
  /** Optional principal role (`'owner'`, `'admin'`, `'user'`, `'guest'`, workspace/guest role). Any `'guest'` or non-owner `'user'` role is enforced fail-closed. */
  readonly principalRole?: FleetPrincipalRole | (string & {}) | undefined;
  /** Optional principal kind (`'owner' | 'device' | 'peer' | 'user' | 'guest'`). Enforced fail-closed alongside `principalRole`. */
  readonly principalKind?: 'owner' | 'device' | 'peer' | 'user' | 'guest' | (string & {}) | undefined;
  /** Optional continuation-token session scope: only returns nodes bound to this `sessionId`. */
  readonly sessionId?: string | undefined;
  /** Optional explicit allowlist of session IDs visible to a guest or non-owner user principal. */
  readonly allowedSessionIds?: readonly string[] | ReadonlySet<string> | undefined;
  /** Optional stable principal identifier (e.g. `owner`, `device:<id>`, `user:<id>`, `guest:<id>`) used for per-principal registration quotas and fail-closed role detection. */
  readonly principalKey?: string | undefined;
  /** Optional principal-tier text redactor (e.g., export redactor for restricted devices, local redactor for owners). */
  readonly redactText?: ((text: string) => string) | undefined;
}

export const RESERVED_OBSERVED_ID_RE = /^obs_/i;
export const RESERVED_SERVICE_ID_RE = /^svc_/i;

const INLINE_CREDENTIAL_SCRUB_PATTERNS: readonly RegExp[] = [
  /([a-z][a-z0-9+.-]*:\/\/)([^:@/\s]+):([^@/\s]+)@/gi,
  /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(?:sk-(?:proj-|ant-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|glpat-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{12,}|AIza[0-9A-Za-z_-]{20,})\b/g,
];

const GUEST_ROLES: ReadonlySet<string> = new Set(['guest', 'view', 'comment', 'participate']);
const NON_OWNER_USER_ROLES: ReadonlySet<string> = new Set(['user', 'viewer', 'participant', 'editor']);
const PRIVILEGED_LOCAL_ROLES: ReadonlySet<string> = new Set(['owner', 'admin']);
const PRIVILEGED_LOCAL_KINDS: ReadonlySet<string> = new Set(['owner', 'device']);

export function scrubInlineCredentials(text: string, redactText?: (text: string) => string): string {
  let out = text;
  out = out.replace(INLINE_CREDENTIAL_SCRUB_PATTERNS[0]!, '$1[REDACTED]@');
  out = out.replace(INLINE_CREDENTIAL_SCRUB_PATTERNS[1]!, '$1 [REDACTED]');
  out = out.replace(INLINE_CREDENTIAL_SCRUB_PATTERNS[2]!, '[REDACTED]');
  if (redactText) {
    out = redactText(out);
  }
  return out;
}

/** True when a fleet node represents a session/worker hosted on a remote cluster node. */
export function isRemoteFleetNode(node: Pick<FleetNodeRecord, 'hostNodeId'>): boolean {
  return typeof node.hostNodeId === 'string' && node.hostNodeId.trim().length > 0;
}

/** Dispatch a control verb to a remote cluster node via `onRemoteControl`. */
export async function dispatchRemoteControl(
  handler: FleetRemoteControlHandler | undefined,
  node: FleetProcessNode,
  verb: FleetControlVerb,
  payload?: FleetRemoteControlPayload,
): Promise<boolean> {
  if (!handler) {
    throw new Error(
      `Remote fleet node "${node.id}" on host "${node.hostNodeId ?? 'unknown'}" cannot be controlled without onRemoteControl handler`,
    );
  }
  const accepted = await handler(node, verb, payload);
  return accepted === true;
}

export function isHostGlobalFleetNode(node: Pick<FleetNodeRecord, 'id' | 'kind' | 'isBackgroundService'>): boolean {
  return (
    Boolean(node.isBackgroundService)
    || RESERVED_OBSERVED_ID_RE.test(node.id)
    || RESERVED_SERVICE_ID_RE.test(node.id)
    || node.kind === 'external-harness'
    || node.kind === 'background-service'
  );
}

export function isPeerVisibleFleetNode(node: FleetNodeRecord): boolean {
  return Boolean(node.sessionId) && !isHostGlobalFleetNode(node);
}

export function isGuestPrincipalFilter(filter: FleetReadFilterOptions | undefined): boolean {
  if (!filter) return false;
  const kind = filter.principalKind?.trim().toLowerCase();
  const role = filter.principalRole?.trim().toLowerCase();
  const key = filter.principalKey?.trim().toLowerCase();
  if (kind === 'guest') return true;
  if (role !== undefined && GUEST_ROLES.has(role)) return true;
  if (key !== undefined && key.startsWith('guest:')) return true;
  return false;
}

export function isNonOwnerUserPrincipalFilter(filter: FleetReadFilterOptions | undefined): boolean {
  if (!filter) return false;
  if (isGuestPrincipalFilter(filter)) return false;
  const kind = filter.principalKind?.trim().toLowerCase();
  const role = filter.principalRole?.trim().toLowerCase();
  const key = filter.principalKey?.trim().toLowerCase();
  if (kind === 'user') return true;
  if (kind !== undefined && kind !== 'peer' && !PRIVILEGED_LOCAL_KINDS.has(kind)) return true;
  if (role !== undefined && (NON_OWNER_USER_ROLES.has(role) || !PRIVILEGED_LOCAL_ROLES.has(role))) {
    return true;
  }
  if (key !== undefined && key.startsWith('user:')) return true;
  return false;
}

export function isGuestOrNonOwnerUserFilter(filter: FleetReadFilterOptions | undefined): boolean {
  return isGuestPrincipalFilter(filter) || isNonOwnerUserPrincipalFilter(filter);
}

export function shouldHideHostProcesses(filter: FleetReadFilterOptions): boolean {
  return (
    filter.hideHostProcesses === true
    || filter.isPeer === true
    || filter.hideApprovalDetails === true
    || isGuestOrNonOwnerUserFilter(filter)
  );
}

export function isRestrictedFleetFilter(filter: FleetReadFilterOptions | undefined): boolean {
  return Boolean(
    filter
      && (filter.hideHostProcesses === true
        || filter.isPeer === true
        || filter.hideApprovalDetails === true
        || filter.sessionId !== undefined
        || filter.allowedSessionIds !== undefined
        || isGuestOrNonOwnerUserFilter(filter)),
  );
}

export function sessionAllowedByList(
  sessionId: string | undefined,
  allowedSessionIds: readonly string[] | ReadonlySet<string>,
): boolean {
  if (!sessionId) return false;
  return 'has' in allowedSessionIds
    ? allowedSessionIds.has(sessionId)
    : allowedSessionIds.includes(sessionId);
}

export function isNodeVisibleToFilter(node: FleetNodeRecord, filter: FleetReadFilterOptions): boolean {
  if (filter.isPeer === true && !isPeerVisibleFleetNode(node)) return false;
  if (shouldHideHostProcesses(filter) && isHostGlobalFleetNode(node)) return false;

  // Fail-closed isolation for 'guest' and non-owner 'user' roles:
  // never expose host/owner fleet nodes or unbound nodes; require explicit session scoping.
  if (isGuestOrNonOwnerUserFilter(filter)) {
    if (!node.sessionId) return false;
    const hasExplicitScope = filter.sessionId !== undefined || filter.allowedSessionIds !== undefined;
    if (!hasExplicitScope) return false;
  }

  if (filter.sessionId !== undefined && node.sessionId !== filter.sessionId) return false;
  if (
    filter.allowedSessionIds !== undefined
    && !sessionAllowedByList(node.sessionId, filter.allowedSessionIds)
  ) {
    return false;
  }
  return true;
}

function stripClusterTopologyFields(node: FleetNodeRecord): FleetNodeRecord {
  if (
    node.hostNodeId === undefined
    && node.remoteSessionId === undefined
    && node.fencingToken === undefined
  ) {
    return node;
  }
  const { hostNodeId: _h, remoteSessionId: _r, fencingToken: _f, ...rest } = node;
  return rest;
}

/**
 * Filter and redact raw `FleetNodeRecord` items according to caller principal boundaries
 * (host-process & background-service isolation for restricted devices, peers, guests, and
 * non-owner users; explicit session scoping; and tier-appropriate redaction).
 */
export function filterFleetNodesForPrincipal(
  nodes: readonly FleetNodeRecord[],
  filter: FleetReadFilterOptions,
): FleetNodeRecord[] {
  const stripTopology = isGuestOrNonOwnerUserFilter(filter);
  const out: FleetNodeRecord[] = [];
  for (const node of nodes) {
    if (!isNodeVisibleToFilter(node, filter)) continue;
    const base = stripTopology ? stripClusterTopologyFields(node) : node;
    const safeLabel = scrubInlineCredentials(base.label, filter.redactText);
    out.push(safeLabel === base.label ? base : { ...base, label: safeLabel });
  }
  return out;
}

/**
 * Filter and redact rich `FleetProcessNode` items according to caller principal boundaries
 * (host-process & background-service isolation for restricted devices, peers, guests, and
 * non-owner users; non-admin approval hiding; session scoping; cluster topology stripping;
 * and tier-appropriate redaction of labels, activity text, attention details, and control failures).
 */
export function filterFleetProcessNodesForPrincipal(
  nodes: readonly FleetProcessNode[],
  filter: FleetReadFilterOptions,
): FleetProcessNode[] {
  const hideHost = shouldHideHostProcesses(filter);
  const hideApprovals = hideHost || filter.hideApprovalDetails === true;
  const stripTopology = isGuestOrNonOwnerUserFilter(filter);
  const out: FleetProcessNode[] = [];
  for (const node of nodes) {
    if (!isNodeVisibleToFilter(node, filter)) continue;

    const safeLabel = scrubInlineCredentials(node.label, filter.redactText);
    const safeActivity: ProcessActivity | undefined = node.activity
      ? {
          ...node.activity,
          text: scrubInlineCredentials(node.activity.text, filter.redactText),
        }
      : undefined;
    const safeControlFailure: ProcessControlFailure | undefined = node.controlFailure
      ? {
          ...node.controlFailure,
          message: scrubInlineCredentials(node.controlFailure.message, filter.redactText),
        }
      : undefined;

    let safeAttention: ProcessAttention | undefined = node.needsAttention;
    if (safeAttention) {
      if (hideApprovals && safeAttention.reason === 'approval') {
        safeAttention = undefined;
      } else if (safeAttention.detail !== undefined) {
        safeAttention = {
          ...safeAttention,
          detail: scrubInlineCredentials(safeAttention.detail, filter.redactText),
        };
      }
    }

    const {
      needsAttention: _origAttn,
      activity: _origAct,
      controlFailure: _origFail,
      observedPid: origPid,
      hostNodeId: origHostNodeId,
      remoteSessionId: origRemoteSessionId,
      fencingToken: origFencingToken,
      ...base
    } = node;

    out.push({
      ...base,
      label: safeLabel,
      ...(safeAttention !== undefined ? { needsAttention: safeAttention } : {}),
      ...(safeActivity !== undefined ? { activity: safeActivity } : {}),
      ...(safeControlFailure !== undefined ? { controlFailure: safeControlFailure } : {}),
      ...(!hideHost && origPid !== undefined ? { observedPid: origPid } : {}),
      ...(!stripTopology && origHostNodeId !== undefined ? { hostNodeId: origHostNodeId } : {}),
      ...(!stripTopology && origRemoteSessionId !== undefined ? { remoteSessionId: origRemoteSessionId } : {}),
      ...(!stripTopology && origFencingToken !== undefined ? { fencingToken: origFencingToken } : {}),
    });
  }
  return out;
}

/** Fail-closed control-plane authorization check for `fleet.*` control RPCs. */
export function assertPrincipalCanControlNode(
  nodeId: string,
  target: FleetProcessNode | undefined,
  readFilter: FleetReadFilterOptions | undefined,
): void {
  if (!readFilter) return;
  if (isGuestPrincipalFilter(readFilter)) {
    throw new Error('Forbidden: guest principals cannot control fleet nodes');
  }
  const isRestrictedCaller = isRestrictedFleetFilter(readFilter);
  if (isRestrictedCaller && (RESERVED_OBSERVED_ID_RE.test(nodeId) || RESERVED_SERVICE_ID_RE.test(nodeId))) {
    throw new Error('Forbidden: only admin principals may control host-observed or background-service fleet nodes');
  }
  if (!target) return;
  if (isRestrictedCaller && isHostGlobalFleetNode(target)) {
    throw new Error(`Forbidden: only admin principals may control ${target.kind} fleet nodes`);
  }
  if (isNonOwnerUserPrincipalFilter(readFilter)) {
    const hasExplicitScope = readFilter.sessionId !== undefined || readFilter.allowedSessionIds !== undefined;
    if (!hasExplicitScope || !target.sessionId) {
      throw new Error('Forbidden: non-owner user principal may only control fleet nodes within allowed sessions');
    }
  }
  if (readFilter.sessionId !== undefined && target.sessionId !== readFilter.sessionId) {
    throw new Error('Forbidden: session-scoped principal may only control fleet nodes bound to its own session');
  }
  if (
    readFilter.allowedSessionIds !== undefined
    && !sessionAllowedByList(target.sessionId, readFilter.allowedSessionIds)
  ) {
    throw new Error('Forbidden: principal may only control fleet nodes within allowed sessions');
  }
  if (readFilter.isPeer === true && !isPeerVisibleFleetNode(target)) {
    throw new Error('Forbidden: peer principals may only control session-bound non-host fleet nodes');
  }
}
