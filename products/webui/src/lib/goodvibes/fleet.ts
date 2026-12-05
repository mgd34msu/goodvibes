import type { OperatorMethodInput, OperatorMethodOutput } from '@goodvibes/engine/contracts';
import type {
  ContractsSummariesInput,
  ContractsSummariesResult,
  ContractsStatusResult,
  ContractRecord,
  CheckpointsCreateInput,
  CheckpointsCreateResult,
  CheckpointsDiffInput,
  CheckpointsDiffResult,
  CheckpointsListInput,
  CheckpointsListResult,
  CheckpointsRestoreInput,
  CheckpointsRestoreResult,
  CheckpointsRestorePreviewInput,
  CheckpointsRestorePreviewResult,
  CheckpointsRevertHunkPreviewInput,
  CheckpointsRevertHunkPreviewResult,
  CheckpointsRevertHunkInput,
  CheckpointsRevertHunkResult,
  FleetArchivedListResult,
  FleetArchiveFinishedResult,
  FleetArchiveResult,
  FleetAttemptsListResult,
  FleetAttemptsPickResult,
  FleetAttemptsJudgeResult,
  FleetObservedSteerResult,
  FleetListInput,
  FleetListResult,
  FleetSnapshotResult,
  FleetUnarchiveResult,
  RewindPlanInput,
  RewindPlanResult,
  RewindApplyInput,
  RewindApplyResult,
} from '../contract-bridge-types';
import {
  interpolateRoute,
  invokeGatewayMethod,
  invokeOperator,
  requestJson,
  webuiRouteFor,
} from './transport';

// ─── Tasks and watchers ──────────────────────────────────────────────────────

export type TaskSnapshotResult = OperatorMethodOutput<'tasks.list'>;
export type RuntimeTaskSummary = TaskSnapshotResult['tasks'][number];
export type TaskActionResult = OperatorMethodOutput<'tasks.cancel'>;
export type TaskCreateInput = OperatorMethodInput<'tasks.create'>;
export type TaskCreateResult = OperatorMethodOutput<'tasks.create'>;
export type WatcherActionResult = OperatorMethodOutput<'watchers.stop'>;

/** Read-only, cancellable contract requests use the generated REST binding. */
async function readContractMethod<M extends 'contracts.get'>(
  methodId: M,
  input: OperatorMethodInput<M>,
  signal?: AbortSignal,
): Promise<OperatorMethodOutput<M>> {
  const route = webuiRouteFor(methodId);
  if (route?.method !== 'GET') throw new Error('Contract inspection is unavailable.');
  const { path, rest } = interpolateRoute(route, input);
  return requestJson(path, { method: route.method, query: rest, signal });
}

export const tasksClient = {
  list: () => invokeOperator('tasks.list'),
  create: (input: TaskCreateInput) => invokeOperator('tasks.create', input),
  cancel: (taskId: string) => invokeOperator('tasks.cancel', { taskId }),
  retry: (taskId: string) => invokeOperator('tasks.retry', { taskId }),
};

// watchers.stop: the fleet-node stop action for a watcher (fleet is a live-process
// reader, not a watcher-authoring surface). Triggers are the Triggers screen's (command/screens).
export const watchersClient = {
  stop: (watcherId: string): Promise<WatcherActionResult> => invokeOperator('watchers.stop', { watcherId }),
};

// CI (ci.*): per-job CI status polling (never a rollup without the job list, see
// ci.status's own description) and standing watches.
export const ciClient = {
  status: (input: OperatorMethodInput<'ci.status'>) => invokeOperator('ci.status', input),
  watches: {
    list: () => invokeOperator('ci.watches.list', {}),
    create: (input: OperatorMethodInput<'ci.watches.create'>) => invokeOperator('ci.watches.create', input),
    delete: (watchId: string) => invokeOperator('ci.watches.delete', { watchId }),
    run: (watchId: string) => invokeOperator('ci.watches.run', { watchId }),
  },
};

// contracts.get is REST-routed; contracts.summaries/status, fleet.*, checkpoints.*,
// rewind.* and sessions.search are ws-only and go through invokeGatewayMethod,
// typed by the contract-bridge-types.ts aliases.
export const contractsClient = {
  // The list reads one summary per contract (counts, status, open question), never the tree.
  summaries: (input: ContractsSummariesInput = {}, signal?: AbortSignal): Promise<ContractsSummariesResult> =>
    invokeGatewayMethod('contracts.summaries', input, signal),
  // With the last revision seen, an unchanged contract answers `{ id, revision, notModified: true }`.
  status: (contractId: string, ifRevision: string | undefined, signal?: AbortSignal): Promise<ContractsStatusResult> =>
    invokeGatewayMethod('contracts.status', ifRevision === undefined ? { contractId } : { contractId, ifRevision }, signal),
  // The whole tree of one contract; the old per-file input list only when it is shown.
  get: (contractId: string, signal?: AbortSignal, options: { includeInputFiles?: boolean } = {}): Promise<ContractRecord> =>
    readContractMethod('contracts.get', options.includeInputFiles ? { contractId, includeInputFiles: true } : { contractId }, signal),
  cancel: async (contractId: string, signal: AbortSignal): Promise<OperatorMethodOutput<'contracts.cancel'>> => {
    const route = webuiRouteFor('contracts.cancel');
    if (route?.method !== 'POST') throw new Error('Contract cancellation is unavailable.');
    const input: OperatorMethodInput<'contracts.cancel'> = { contractId, reason: 'Cancelled by the user from WebUI.' };
    const { path, rest } = interpolateRoute(route, input);
    const result = await requestJson(path, { method: route.method, body: rest, signal });
    if (typeof result !== 'object' || result === null || !('cancelled' in result)
      || typeof result.cancelled !== 'boolean' || Object.keys(result).length !== 1) {
      throw new Error('The daemon returned an unreadable cancellation response.');
    }
    return { cancelled: result.cancelled };
  },
};

export const fleetClient = {
  snapshot: () => invokeGatewayMethod<'fleet.snapshot', FleetSnapshotResult>('fleet.snapshot', {}),
  list: (input?: FleetListInput) => invokeGatewayMethod<'fleet.list', FleetListResult>('fleet.list', input ?? {}),
  archive: (id: string) => invokeGatewayMethod<'fleet.archive', FleetArchiveResult>('fleet.archive', { id }),
  unarchive: (id: string) => invokeGatewayMethod<'fleet.unarchive', FleetUnarchiveResult>('fleet.unarchive', { id }),
  archiveFinished: () => invokeGatewayMethod<'fleet.archiveFinished', FleetArchiveFinishedResult>('fleet.archiveFinished', {}),
  archivedList: () => invokeGatewayMethod<'fleet.archived.list', FleetArchivedListResult>('fleet.archived.list', {}),
  // Act on what the node's capabilities offer; a node that does not offer the
  // action is refused FLEET_ACTION_UNAVAILABLE, an unknown id FLEET_NODE_NOT_FOUND.
  stop: (id: string, cascade = false) => invokeGatewayMethod('fleet.stop', cascade ? { id, cascade } : { id }),
  interrupt: (id: string) => invokeGatewayMethod('fleet.interrupt', { id }),
  resume: (id: string) => invokeGatewayMethod('fleet.resume', { id }),
  // Best-of-N attempt resolution. list is
  // read-only (held-merge candidate groups with per-candidate diffs + any prior judge
  // proposal); judge PROPOSES a winner with reasons, explicitly model judgment
  // (scoredBy:'model'), never an auto-pick; pick is the ONE-ACT verb: confirm defaults
  // to true here because every caller in this app (AttemptComparison's ConfirmSheet)
  // already ran its own human confirmation before calling pick, so the daemon should
  // actually apply, not hand back a preview that needs confirming a second time. Pass
  // confirm:false explicitly to get the structured preview (candidates + diffs + any
  // judge proposal) without applying anything. Output.applied says what really
  // happened, a caller must check it rather than assume confirm:true always merges
  // (a stale/no-longer-ready group can still come back requiresConfirm:true,
  // applied:false). An unknown/not-ready group is a 409 CONFLICT (lib/errors.ts
  // isConflictError), never a partial merge.
  attempts: {
    list: (workstreamId?: string) =>
      invokeGatewayMethod<'fleet.attempts.list', FleetAttemptsListResult>(
        'fleet.attempts.list',
        workstreamId ? { workstreamId } : {},
      ),
    pick: (groupId: string, winnerItemId: string, confirm = true) =>
      invokeGatewayMethod<'fleet.attempts.pick', FleetAttemptsPickResult>(
        'fleet.attempts.pick',
        { groupId, winnerItemId, confirm },
      ),
    judge: (groupId: string) =>
      invokeGatewayMethod<'fleet.attempts.judge', FleetAttemptsJudgeResult>('fleet.attempts.judge', { groupId }),
  },
  // graph.get: the dependency-graph view
  // of one workstream, nodes (id, title, state, cluster, files, merge state,
  // blocked reason, orphaned flag, deepest-remaining-path depth, stalled tell,
  // agent), edges (from depends-on to), and the elastic-pool state (ready/running
  // counts, at-cap, cap key + size, any spawn refusal). Unlike its fleet.* siblings
  // above (ws-only), this is REST-routed through EXTRA_METHOD_ROUTES with
  // workstreamId as a path param. 404s when the workstreamId is unknown to this daemon.
  graph: {
    get: (workstreamId: string) => invokeOperator('fleet.graph.get', { workstreamId }),
  },
  // observed.steer: steer an
  // externally-launched coding-agent session over its genuine channel (tmux
  // send-keys). `id` is the OBSERVED NODE's own id (observed:<pid>, not a
  // sessionId, these rows carry no sessionRef). ws-only, generic-invoke, same
  // family as fleet.attempts.* above. Callers must gate this on
  // node.observed.steer.kind === 'tmux' first, a 'none' channel means there is
  // nothing to steer, and the daemon's own honest reason should render instead
  // of ever calling this. The text is only typed unless `submit` is true, and the
  // call waits while the owner is asked to approve it.
  observed: {
    steer: (id: string, text: string, options?: { submit?: boolean }) =>
      invokeGatewayMethod<'fleet.observed.steer', FleetObservedSteerResult>('fleet.observed.steer', {
        id,
        text,
        ...(options?.submit === true ? { submit: true } : {}),
      }),
  },
};

export const checkpointsClient = {
  list: (input?: CheckpointsListInput) => invokeGatewayMethod<'checkpoints.list', CheckpointsListResult>('checkpoints.list', input ?? {}),
  create: (input: CheckpointsCreateInput) => invokeGatewayMethod<'checkpoints.create', CheckpointsCreateResult>('checkpoints.create', input),
  diff: (input: CheckpointsDiffInput) => invokeGatewayMethod<'checkpoints.diff', CheckpointsDiffResult>('checkpoints.diff', input),
  restore: (input: CheckpointsRestoreInput) =>
    invokeGatewayMethod<'checkpoints.restore', CheckpointsRestoreResult>('checkpoints.restore', input),
  restorePreview: (input: CheckpointsRestorePreviewInput) =>
    invokeGatewayMethod<'checkpoints.restorePreview', CheckpointsRestorePreviewResult>('checkpoints.restorePreview', input),
  // revertHunkPreview/revertHunk: the review-cockpit's REJECT→REVERT flow.
  // preview is read-only (validates the hunk still reverse-applies, mints a ~2min
  // single-use confirmToken, or answers applies:false with a human conflict string and
  // a null token); revertHunk consumes the token to snapshot-then-reverse-apply exactly
  // that one hunk. A stale/drifted hunk is an honest 409 CONFLICT (lib/errors.ts
  // isConflictError), never a partial write; the caller re-reads the diff and retries.
  revertHunkPreview: (input: CheckpointsRevertHunkPreviewInput) =>
    invokeGatewayMethod<'checkpoints.revertHunkPreview', CheckpointsRevertHunkPreviewResult>('checkpoints.revertHunkPreview', input),
  revertHunk: (input: CheckpointsRevertHunkInput) =>
    invokeGatewayMethod<'checkpoints.revertHunk', CheckpointsRevertHunkResult>('checkpoints.revertHunk', input),
};

// rewind.plan/apply: the unified message-anchored rewind, a terraform-style
// dry-run/apply pair over the platform's history stores. plan previews what restoring
// files and/or conversation to a turn anchor would change and mints a single-use
// confirmToken; apply consumes it, records an undo point (a pre-restore safety checkpoint
// and/or a captured conversation snapshot) so the rewind is itself reversible, and emits
// REWIND_APPLIED. `transport: ["ws"]` only, generic-invoke-only like checkpoints.* above.
// The conversation scope may be reported unavailable in the plan's `warnings` on a runtime
// with no conversation store wired, SessionRewind renders that honestly, never faked.
export const rewindClient = {
  plan: (input: RewindPlanInput) => invokeGatewayMethod<'rewind.plan', RewindPlanResult>('rewind.plan', input),
  apply: (input: RewindApplyInput) => invokeGatewayMethod<'rewind.apply', RewindApplyResult>('rewind.apply', input),
  undo: (input: OperatorMethodInput<'rewind.undo'>) => invokeGatewayMethod('rewind.undo', input),
};
