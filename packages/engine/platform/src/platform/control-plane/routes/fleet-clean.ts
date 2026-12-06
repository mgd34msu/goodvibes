/**
 * routes/fleet-clean.ts — `fleet.clean` gateway handler for safely inspecting
 * and stopping orphaned (dead same-host client PID) or hung/stalled background
 * jobs without touching detached/scheduled/survive-session work or jobs awaiting
 * human approval/attention.
 */
import { hostname } from 'node:os';
import { resolve, sep } from 'node:path';
import type { GatewayMethodHandler } from '../method-catalog-shared.js';
import type {
  FleetDaemonInfo,
  ProcessKind,
  ProcessNode,
  ProcessOrigin,
  ProcessRegistry,
  ProcessState,
} from '../../runtime/fleet/types.js';
import { FLEET_NODE_KINDS } from '../../../events/fleet.js';
import { TERMINAL_PROCESS_STATES } from '../../runtime/fleet/terminal-states.js';
import { DEFAULT_STALL_TELL_MS } from '../../runtime/fleet/headlines.js';
import { withEvaluatedOriginAlive } from '../origin-liveness.js';
import { GatewayVerbError } from './gateway-verb-error.js';
import { readInvocationParams } from './invocation-params.js';
import { reachableNodes } from './fleet.js';

export type FleetCleanRegistry = Pick<ProcessRegistry, 'query' | 'kill'>;

export interface FleetCleanOptions {
  readonly daemonInfo?: (() => FleetDaemonInfo) | undefined;
  readonly isDetachedSurviveSession?: ((sessionId: string) => boolean) | undefined;
}

export interface FleetCleanMatch {
  readonly id: string;
  readonly kind: ProcessKind;
  readonly label: string;
  readonly state: ProcessNode['state'];
  readonly reason: 'orphaned' | 'hung';
  readonly detail: string;
  readonly projectRoot?: string | undefined;
  readonly origin?: ProcessOrigin | undefined;
  readonly stopped: boolean;
}

export interface FleetCleanResult {
  readonly dryRun: boolean;
  readonly daemonHost: string;
  readonly daemon?: FleetDaemonInfo | undefined;
  readonly inspected: number;
  readonly matched: readonly FleetCleanMatch[];
  readonly stopped: number;
  readonly affected: readonly string[];
  readonly skipped: number;
}

/** Kinds that are daemon-standing or externally observed: never auto-cleaned as orphaned or hung. */
const NEVER_AUTO_CLEAN_KINDS: ReadonlySet<ProcessKind> = new Set<ProcessKind>([
  'schedule',
  'trigger',
  'hook-action',
  'watcher',
  'observed-external',
  'code-index',
]);

/** Active-working states eligible for custom `stalledForMs` quiet-duration hung detection. */
const ACTIVE_HUNG_STATES: ReadonlySet<ProcessState> = new Set<ProcessState>([
  'thinking',
  'executing-tool',
  'streaming',
  'retrying',
  'stalled',
]);

/** Originating programs representing intentionally detached or daemon-owned work. */
const DETACHED_ORIGIN_PROGRAMS: ReadonlySet<string> = new Set([
  'schedule',
  'trigger',
  'channel',
  'daemon',
  'work-plan',
]);

function normalizeRoot(input: string): string {
  const resolved = resolve(input.trim());
  if (resolved.length > 1 && resolved.endsWith(sep)) {
    return resolved.slice(0, -1);
  }
  return resolved;
}

function matchesProjectRoot(candidate: string, filterRoot: string): boolean {
  const normalized = normalizeRoot(candidate);
  if (normalized === filterRoot) return true;
  if (filterRoot === sep) return normalized.startsWith(sep);
  return normalized.startsWith(`${filterRoot}${sep}`);
}

function formatQuietDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return remMinutes > 0 ? `${hours}h ${remMinutes}m` : `${hours}h`;
}

function parseKindsFilter(raw: unknown): ReadonlySet<ProcessKind> | undefined {
  if (raw === undefined || raw === null) return undefined;
  let values: string[];
  if (Array.isArray(raw)) {
    if (!raw.every((entry) => typeof entry === 'string')) {
      throw new GatewayVerbError('Invalid kinds: expected an array of fleet node kinds', 'INVALID_ARGUMENT', 400, 'kinds');
    }
    values = raw;
  } else if (typeof raw === 'string') {
    values = raw.split(',').map((entry) => entry.trim()).filter(Boolean);
  } else {
    throw new GatewayVerbError('Invalid kinds: expected an array of fleet node kinds', 'INVALID_ARGUMENT', 400, 'kinds');
  }
  const invalid = values.filter((kind) => !(FLEET_NODE_KINDS as readonly string[]).includes(kind));
  if (invalid.length > 0) {
    throw new GatewayVerbError(`Unknown fleet kind(s): ${invalid.join(', ')}`, 'INVALID_ARGUMENT', 400, 'kinds');
  }
  return values.length > 0 ? new Set(values as ProcessKind[]) : undefined;
}

function hasMatchedAncestor(
  node: ProcessNode,
  byId: ReadonlyMap<string, ProcessNode>,
  matchedIds: ReadonlySet<string>,
): boolean {
  let cursor = node.parentId;
  const visited = new Set<string>([node.id]);
  while (cursor && !visited.has(cursor)) {
    if (matchedIds.has(cursor)) return true;
    visited.add(cursor);
    cursor = byId.get(cursor)?.parentId;
  }
  return false;
}

function isDetachedProtectedNode(
  node: ProcessNode,
  byId: ReadonlyMap<string, ProcessNode>,
  isDetachedSurviveSession?: (sessionId: string) => boolean,
): boolean {
  let cursor: ProcessNode | undefined = node;
  const visited = new Set<string>();
  while (cursor && !visited.has(cursor.id)) {
    visited.add(cursor.id);
    if (NEVER_AUTO_CLEAN_KINDS.has(cursor.kind)) return true;
    const origin = cursor.origin;
    if (origin?.detached === true) return true;
    if (origin?.program !== undefined && DETACHED_ORIGIN_PROGRAMS.has(origin.program)) return true;
    if (
      typeof cursor.raw === 'object'
      && cursor.raw !== null
      && (cursor.raw as { readonly effectiveDetachPolicy?: unknown }).effectiveDetachPolicy === 'survive'
    ) {
      return true;
    }
    if (isDetachedSurviveSession) {
      const refSessionId = cursor.sessionRef?.sessionId;
      const originSessionId = origin?.sessionId;
      if (refSessionId !== undefined && isDetachedSurviveSession(refSessionId)) return true;
      if (
        originSessionId !== undefined
        && originSessionId !== refSessionId
        && isDetachedSurviveSession(originSessionId)
      ) {
        return true;
      }
    }
    cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
  }
  return false;
}

function isDependencyBlockedContractNode(node: ProcessNode): boolean {
  if (node.kind !== 'contract-group' && node.kind !== 'contract-unit') return false;
  const raw = node.raw as {
    readonly status?: unknown;
    readonly group?: { readonly status?: unknown } | undefined;
    readonly unit?: { readonly status?: unknown } | undefined;
  } | undefined;
  if (raw?.status === 'blocked') return true;
  if (node.kind === 'contract-group' && raw?.group?.status === 'blocked') return true;
  if (node.kind === 'contract-unit' && raw?.unit?.status === 'blocked') return true;
  return false;
}

function collectDescendants(
  rootId: string,
  childrenByParent: ReadonlyMap<string, readonly ProcessNode[]>,
): readonly ProcessNode[] {
  const result: ProcessNode[] = [];
  const visited = new Set<string>([rootId]);
  const stack = [...(childrenByParent.get(rootId) ?? [])];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (visited.has(current.id)) continue;
    visited.add(current.id);
    result.push(current);
    const children = childrenByParent.get(current.id);
    if (children) {
      for (const child of children) {
        if (!visited.has(child.id)) stack.push(child);
      }
    }
  }
  return result;
}

/** `fleet.clean` gateway handler: inspect (`dryRun: true`) or stop orphaned/hung jobs. */
export function createFleetCleanHandler(
  registry: FleetCleanRegistry,
  options?: FleetCleanOptions,
): GatewayMethodHandler {
  return (invocation): FleetCleanResult => {
    const params = readInvocationParams(invocation);
    if (params.dryRun !== undefined && typeof params.dryRun !== 'boolean') {
      throw new GatewayVerbError('Invalid dryRun: expected a boolean', 'INVALID_ARGUMENT', 400, 'dryRun');
    }
    if (params.includeDetached !== undefined && typeof params.includeDetached !== 'boolean') {
      throw new GatewayVerbError('Invalid includeDetached: expected a boolean', 'INVALID_ARGUMENT', 400, 'includeDetached');
    }
    const dryRun = params.dryRun === true;
    const includeDetached = params.includeDetached === true;

    const orphanedParam = params.orphaned === undefined ? undefined
      : typeof params.orphaned === 'boolean' ? params.orphaned
        : (() => { throw new GatewayVerbError('Invalid orphaned: expected a boolean', 'INVALID_ARGUMENT', 400, 'orphaned'); })();
    const hungParam = params.hung === undefined ? undefined
      : typeof params.hung === 'boolean' ? params.hung
        : (() => { throw new GatewayVerbError('Invalid hung: expected a boolean', 'INVALID_ARGUMENT', 400, 'hung'); })();

    const checkOrphaned = orphanedParam ?? (hungParam === true ? false : true);
    const checkHung = hungParam ?? (orphanedParam === true ? false : true);

    const hasExplicitStalledForMs = params.stalledForMs !== undefined && params.stalledForMs !== null;
    let effectiveStalledForMs = DEFAULT_STALL_TELL_MS;
    if (hasExplicitStalledForMs) {
      if (typeof params.stalledForMs !== 'number' || !Number.isFinite(params.stalledForMs) || params.stalledForMs < 0) {
        throw new GatewayVerbError('Invalid stalledForMs: expected a non-negative number', 'INVALID_ARGUMENT', 400, 'stalledForMs');
      }
      effectiveStalledForMs = params.stalledForMs;
    }

    let normalizedFilterRoot: string | undefined;
    if (params.projectRoot !== undefined && params.projectRoot !== null) {
      if (typeof params.projectRoot !== 'string' || params.projectRoot.trim().length === 0) {
        throw new GatewayVerbError('Invalid projectRoot: expected a non-empty string', 'INVALID_ARGUMENT', 400, 'projectRoot');
      }
      normalizedFilterRoot = normalizeRoot(params.projectRoot);
    }

    const kindsFilter = parseKindsFilter(params.kinds);
    const daemon = options?.daemonInfo?.();
    const daemonHost = daemon?.host ?? hostname();
    const livenessCache = new Map<string, boolean | undefined>();

    const isAdmin = invocation.context.admin === true;
    const callerPrincipal = invocation.context.principalId?.trim() || undefined;
    const ownedByCaller = (node: ProcessNode): boolean => isAdmin
      || (callerPrincipal !== undefined && node.origin?.principal === callerPrincipal);

    const snapshot = registry.query();
    const fullById = new Map<string, ProcessNode>(snapshot.nodes.map((node) => [node.id, node]));
    const childrenByParent = new Map<string, ProcessNode[]>();
    for (const node of snapshot.nodes) {
      if (!node.parentId) continue;
      let children = childrenByParent.get(node.parentId);
      if (!children) {
        children = [];
        childrenByParent.set(node.parentId, children);
      }
      children.push(node);
    }

    const reachable = reachableNodes(snapshot.nodes);
    const reachableOwnedIds = new Set<string>(
      reachable.filter((node) => ownedByCaller(node)).map((node) => node.id),
    );
    const isProtectedNode = (candidate: ProcessNode): boolean =>
      NEVER_AUTO_CLEAN_KINDS.has(candidate.kind)
      || candidate.state === 'awaiting-approval'
      || candidate.needsAttention !== undefined
      || (!includeDetached && isDetachedProtectedNode(candidate, fullById, options?.isDetachedSurviveSession));

    const canSafelyCascadeKill = (nodeId: string): boolean => {
      for (const descendant of collectDescendants(nodeId, childrenByParent)) {
        if (TERMINAL_PROCESS_STATES.has(descendant.state)) continue;
        if (!isAdmin && !reachableOwnedIds.has(descendant.id)) return false;
        if (isProtectedNode(descendant)) return false;
      }
      return true;
    };

    const isSingleNodeHung = (candidate: ProcessNode): boolean => {
      if (TERMINAL_PROCESS_STATES.has(candidate.state)) return false;
      if (isDependencyBlockedContractNode(candidate)) return false;
      const lastActivityAt = candidate.currentActivity?.at ?? candidate.startedAt;
      const quietMs = candidate.stall?.quietForMs
        ?? (lastActivityAt !== undefined ? Math.max(0, snapshot.capturedAt - lastActivityAt) : 0);
      return hasExplicitStalledForMs
        ? ACTIVE_HUNG_STATES.has(candidate.state) && quietMs >= effectiveStalledForMs
        : candidate.state === 'stalled' || candidate.stall !== undefined;
    };

    const hasProgressingLiveDescendant = (nodeId: string): boolean => {
      for (const descendant of collectDescendants(nodeId, childrenByParent)) {
        if (TERMINAL_PROCESS_STATES.has(descendant.state)) continue;
        if (!isSingleNodeHung(descendant)) return true;
      }
      return false;
    };

    interface Candidate {
      readonly node: ProcessNode;
      readonly evaluatedOrigin: ProcessOrigin | undefined;
      readonly projectRoot: string | undefined;
      readonly reason: 'orphaned' | 'hung';
      readonly detail: string;
    }

    const eligible: ProcessNode[] = [];
    const candidates: Candidate[] = [];
    for (const node of reachable) {
      if (TERMINAL_PROCESS_STATES.has(node.state)) continue;
      if (node.serves !== 'you') continue;
      if (!node.capabilities.killable) continue;
      if (!ownedByCaller(node)) continue;
      if (kindsFilter && !kindsFilter.has(node.kind)) continue;

      const nodeProjectRoot = node.projectRoot ?? node.origin?.projectRoot;
      if (normalizedFilterRoot !== undefined) {
        if (!nodeProjectRoot || !matchesProjectRoot(nodeProjectRoot, normalizedFilterRoot)) continue;
      }

      eligible.push(node);

      // Symmetric safety guards applied to BOTH orphaned and hung classification:
      if (isProtectedNode(node)) continue;
      if (!canSafelyCascadeKill(node.id)) continue;

      const evaluatedOrigin = withEvaluatedOriginAlive(node.origin, daemonHost, livenessCache);

      let match: { readonly reason: 'orphaned' | 'hung'; readonly detail: string } | undefined;

      if (
        checkOrphaned
        && evaluatedOrigin !== undefined
        && evaluatedOrigin.host === daemonHost
        && evaluatedOrigin.pid !== undefined
        && Number.isInteger(evaluatedOrigin.pid)
        && evaluatedOrigin.pid > 0
        && evaluatedOrigin.alive === false
      ) {
        const program = evaluatedOrigin.program ?? 'client';
        match = {
          reason: 'orphaned',
          detail: `origin ${program} (pid ${evaluatedOrigin.pid}) on ${evaluatedOrigin.host} exited`,
        };
      }

      if (
        match === undefined
        && checkHung
        && isSingleNodeHung(node)
        && !hasProgressingLiveDescendant(node.id)
      ) {
        const lastActivityAt = node.currentActivity?.at ?? node.startedAt;
        const quietMs = node.stall?.quietForMs
          ?? (lastActivityAt !== undefined ? Math.max(0, snapshot.capturedAt - lastActivityAt) : 0);
        const quietStr = node.stall !== undefined || lastActivityAt !== undefined
          ? ` (${formatQuietDuration(quietMs)})`
          : '';
        match = {
          reason: 'hung',
          detail: `stalled${quietStr}`,
        };
      }

      if (match !== undefined) {
        candidates.push({
          node,
          evaluatedOrigin,
          projectRoot: nodeProjectRoot,
          reason: match.reason,
          detail: match.detail,
        });
      }
    }

    // Tree deduplication: keep only the top-most matched ancestor so cascade kill stops the tree once.
    const matchedIds = new Set<string>(candidates.map((candidate) => candidate.node.id));
    const roots = candidates.filter((candidate) => !hasMatchedAncestor(candidate.node, fullById, matchedIds));

    const affectedSet = new Set<string>();
    const matched: FleetCleanMatch[] = [];
    let stoppedCount = 0;

    for (const item of roots) {
      let stopped = false;
      if (!dryRun && canSafelyCascadeKill(item.node.id)) {
        const killed = registry.kill(item.node.id, { cascade: true });
        if (killed.length > 0) {
          stopped = true;
          stoppedCount += 1;
          for (const id of killed) affectedSet.add(id);
        }
      }
      matched.push({
        id: item.node.id,
        kind: item.node.kind,
        label: item.node.label,
        state: item.node.state,
        reason: item.reason,
        detail: item.detail,
        ...(item.projectRoot !== undefined ? { projectRoot: item.projectRoot } : {}),
        ...(item.evaluatedOrigin !== undefined ? { origin: item.evaluatedOrigin } : {}),
        stopped,
      });
    }

    const coveredIds = new Set<string>(affectedSet);
    for (const item of matched) {
      if (dryRun || item.stopped) {
        coveredIds.add(item.id);
        for (const descendant of collectDescendants(item.id, childrenByParent)) {
          coveredIds.add(descendant.id);
        }
      }
    }
    const skipped = eligible.filter((node) => !coveredIds.has(node.id)).length;

    return {
      dryRun,
      daemonHost,
      ...(daemon !== undefined ? { daemon } : {}),
      inspected: eligible.length,
      matched,
      stopped: stoppedCount,
      affected: [...affectedSet],
      skipped,
    };
  };
}
