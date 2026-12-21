import { randomUUID } from 'node:crypto';
import {
  DriverIdSchema,
  type DriverId,
  type PermissionMode,
} from '@goodvibes/contracts';
import type {
  FleetControlVerb,
  FleetProcessNode,
  FleetRemoteControlPayload,
} from '@goodvibes/fleet';
import type {
  ClusterJobLeaseManager,
  ClusterManagedPolicy,
  ClusterNodePowerState,
  ClusterNodeRecord,
  ClusterService,
  JobClaimFrame,
  JobControlAction,
  JobDeltaFrame,
  JobResultFrame,
  MemoryReplicationBridge,
  ReplicableMemoryStorePort,
  SessionReplicationManager,
} from '@goodvibes/mod-cluster';
import type { MemoryModuleHandle } from '@goodvibes/mod-memory';
import type { PowerManager } from '@goodvibes/mod-power';
import type {
  WorkflowEngine,
  WorkflowRemoteStepExecutor,
  WorkflowStepDef,
  WorkflowStepRunContext,
} from '@goodvibes/mod-workflows';
import { redactLocalText } from '@goodvibes/redaction';
import {
  isCloudMetadataHost,
  isRestrictedHost,
  pinnedHttpRequestAnyAddress,
  readBoundedJsonStrict,
  resolveSafeServiceDestination,
} from '@goodvibes/sandbox';
import {
  buildDefaultExportRedactionContext,
  intersectPermissionModes,
  isPeerPrincipal,
  readSessionCeiling,
  requestPrincipalStorage,
} from './auth-principals.ts';
import type {
  DaemonContext,
  SpawnDelegatedSessionRequest,
  SpawnDelegatedSessionResult,
} from './daemon-context.ts';
import {
  applyNonOwnerPostureAndReclamp,
  getEffectivePrincipalPermissionCeiling,
} from './non-owner-posture.ts';

export interface DaemonClusterBridges {
  readonly getJobLeaseManager: () => ClusterJobLeaseManager | null;
  readonly getMemoryReplicationBridge: () => MemoryReplicationBridge | null;
  readonly getSessionReplicationManager: () => SessionReplicationManager | null;
  readonly onClusterReady: (svc: ClusterService | null) => void;
  readonly onMemoryReady: (handle: MemoryModuleHandle | null) => void;
  readonly onWorkflowsReady: (engine: WorkflowEngine | null) => void;
  readonly onPowerReady: (mgr: PowerManager | null) => void;
  readonly syncLocalPowerState: (overrideState?: ClusterNodePowerState) => void;
  readonly handleWorkerDisconnect: (nodeId: string) => void;
  readonly handleRemoteFleetControl: (
    node: FleetProcessNode,
    verb: FleetControlVerb,
    payload?: FleetRemoteControlPayload,
  ) => Promise<boolean>;
  readonly trySpawnRemoteDelegatedSession: (
    req: SpawnDelegatedSessionRequest & { readonly onSessionCreated?: ((sessionId: string) => void) | undefined },
  ) => Promise<SpawnDelegatedSessionResult | null>;
  readonly createWorkflowRemoteStepExecutor: () => WorkflowRemoteStepExecutor<WorkflowStepDef, WorkflowStepRunContext>;
  readonly publishMemoryDelta: () => {
    readonly sent: boolean;
    readonly exportedEntries: number;
    readonly exportedTombstones: number;
  };
  readonly dispose: () => void;
}

interface RemoteDelegatedJobBinding {
  readonly jobId: string;
  readonly localSessionId: string;
  readonly remoteSessionId: string;
  readonly workerNodeId: string;
  readonly fencingEpoch: number;
  readonly assistantMessageId: string;
  readonly effectiveMode: PermissionMode;
  accumulatedContent: string;
}

function mapFleetVerbToJobControlAction(verb: FleetControlVerb): JobControlAction {
  switch (verb) {
    case 'interrupt':
    case 'kill':
    case 'pause':
    case 'resume':
    case 'steer':
      return verb;
  }
}

function toClusterManagedPolicy(daemon: DaemonContext): ClusterManagedPolicy | null {
  if (!daemon.managedPolicy) return null;
  return {
    schemaVersion: 1,
    organization: daemon.managedPolicy.organization,
    ...(daemon.managedPolicy.supportUrl ? { supportUrl: daemon.managedPolicy.supportUrl } : {}),
    ...(daemon.managedPolicy.limits ? { limits: daemon.managedPolicy.limits } : {}),
    ...(daemon.managedPolicy.lockedSettings ? { lockedSettings: daemon.managedPolicy.lockedSettings } : {}),
  };
}

function isClusterNodeAwake(node: ClusterNodeRecord): boolean {
  return node.online && !node.draining && node.powerState === 'awake';
}

export function createDaemonClusterBridges(getDaemon: () => DaemonContext): DaemonClusterBridges {
  let clusterService: ClusterService | null = null;
  let memoryHandle: MemoryModuleHandle | null = null;
  let workflowsEngine: WorkflowEngine | null = null;
  let powerManager: PowerManager | null = null;

  let jobLeaseManager: ClusterJobLeaseManager | null = null;
  let memoryBridge: MemoryReplicationBridge | null = null;
  let sessionReplication: SessionReplicationManager | null = null;

  const detachFns: Array<() => void> = [];
  const jobBindingsByJobId = new Map<string, RemoteDelegatedJobBinding>();
  const jobIdByLocalSessionId = new Map<string, string>();
  const jobIdByRemoteSessionId = new Map<string, string>();

  const clearDetachFns = (): void => {
    while (detachFns.length > 0) {
      const fn = detachFns.pop();
      try {
        fn?.();
      } catch {
        // Best-effort detach on unload/shutdown
      }
    }
  };

  const resolveLocalPowerState = (): ClusterNodePowerState => {
    if (!powerManager) return 'awake';
    try {
      const st = powerManager.status();
      if (st.blockedByBattery) {
        return 'battery-blocked';
      }
      return 'awake';
    } catch {
      return 'awake';
    }
  };

  const syncLocalPowerState = (overrideState?: ClusterNodePowerState): void => {
    if (!clusterService) return;
    const targetState = overrideState ?? resolveLocalPowerState();
    const localNodeId = clusterService.group.nodeId;
    try {
      clusterService.coordinator.setPowerState(localNodeId, targetState);
    } catch {
      // Non-fatal if local node is not registered in coordinator table yet
    }
  };

  const handleWorkerDisconnect = (nodeId: string): void => {
    const trimmed = nodeId.trim();
    if (!trimmed) return;
    const daemon = getDaemon();
    if (workflowsEngine) {
      try {
        workflowsEngine.handleWorkerDisconnect(trimmed);
      } catch {
        // Best-effort workflow failover persistence
      }
    }
    if (jobLeaseManager) {
      try {
        jobLeaseManager.reclaimExpiredLeases();
      } catch {
        // ignore
      }
    }
    for (const binding of [...jobBindingsByJobId.values()]) {
      if (binding.workerNodeId !== trimmed) continue;
      try {
        daemon.fleet.finishNode(`sub_${binding.localSessionId}`, 'error', { allowOverwritePaused: true });
      } catch {
        // ignore
      }
    }
  };

  const applyJobDeltaToLocalSession = (frame: JobDeltaFrame): void => {
    const daemon = getDaemon();
    if (daemon.live.daemonStopped || daemon.sink.isClosed()) return;
    const binding = jobBindingsByJobId.get(frame.jobId);
    if (!binding || binding.fencingEpoch !== frame.fencingEpoch) return;
    const safeChunk = redactLocalText(frame.content, daemon.secretValuesProvider());
    if (frame.deltaKind === 'text') {
      binding.accumulatedContent += safeChunk;
      const now = daemon.clockNow();
      try {
        daemon.sink.commit([{
          sessionId: binding.localSessionId,
          event: {
            type: 'message.upserted',
            message: {
              id: binding.assistantMessageId,
              sessionId: binding.localSessionId,
              role: 'assistant',
              content: binding.accumulatedContent,
              deliveryState: 'streaming',
              createdAt: now,
              updatedAt: now,
            },
          },
        }]);
      } catch {
        // ignore if session closed/deleted concurrently
      }
    }
    try {
      daemon.fleet.recordActivity(`sub_${binding.localSessionId}`, {
        kind: frame.deltaKind === 'status' ? 'phase' : 'output-line',
        text: safeChunk.slice(0, 160),
        at: frame.sentAt,
      });
    } catch {
      // ignore
    }
  };

  const applyJobResultToLocalSession = (frame: JobResultFrame): void => {
    const daemon = getDaemon();
    if (daemon.live.daemonStopped || daemon.sink.isClosed()) return;
    const binding = jobBindingsByJobId.get(frame.jobId);
    if (!binding || binding.fencingEpoch !== frame.fencingEpoch) return;

    const now = daemon.clockNow();
    const secretVals = daemon.secretValuesProvider();
    let finalText = binding.accumulatedContent;
    if (typeof frame.result === 'string' && frame.result.trim()) {
      finalText = redactLocalText(frame.result, secretVals);
    } else if (frame.result && typeof frame.result === 'object' && !Array.isArray(frame.result)) {
      const rec = frame.result as Record<string, unknown>;
      if (typeof rec['output'] === 'string' && rec['output'].trim()) {
        finalText = redactLocalText(rec['output'], secretVals);
      } else if (typeof rec['summary'] === 'string' && rec['summary'].trim() && !finalText) {
        finalText = redactLocalText(rec['summary'], secretVals);
      }
      // Monotonic taint/exposure propagation back from remote worker result
      if (rec['exposed'] === true || Array.isArray(rec['exposure'])) {
        daemon.exposure.record(binding.localSessionId, 'mcp', `cluster-worker:${frame.workerNodeId}`);
        if (finalText) {
          daemon.policy.taintLedger.recordRead(
            binding.localSessionId,
            'mcp',
            `cluster-worker:${frame.workerNodeId}`,
            finalText,
          );
        }
      }
    }
    if (!frame.ok && frame.error) {
      const safeErr = redactLocalText(frame.error, secretVals);
      finalText = finalText ? `${finalText}\n\n[Remote worker error: ${safeErr}]` : `[Remote worker error: ${safeErr}]`;
    }

    try {
      if (finalText) {
        daemon.sink.commit([{
          sessionId: binding.localSessionId,
          event: {
            type: 'message.upserted',
            message: {
              id: binding.assistantMessageId,
              sessionId: binding.localSessionId,
              role: 'assistant',
              content: finalText,
              deliveryState: frame.ok ? 'sent' : 'failed',
              createdAt: now,
              updatedAt: now,
            },
          },
        }]);
      }
      const sess = daemon.sink.getSession(binding.localSessionId);
      if (sess && sess.status !== 'closed') {
        daemon.sink.commit([{
          sessionId: binding.localSessionId,
          event: {
            type: 'session.updated',
            session: {
              ...sess,
              activeTurnId: null,
              status: 'idle',
              updatedAt: now,
            },
          },
        }]);
      }
      daemon.fleet.finishNode(`sub_${binding.localSessionId}`, frame.ok ? 'done' : 'error', {
        allowOverwritePaused: true,
      });
      daemon.releaseDelegatedChild(binding.localSessionId);
    } catch {
      // ignore if session deleted concurrently
    }

    jobBindingsByJobId.delete(frame.jobId);
    jobIdByLocalSessionId.delete(binding.localSessionId);
    jobIdByRemoteSessionId.delete(binding.remoteSessionId);
  };

  const rebindMemoryBridge = (): void => {
    memoryBridge = null;
    if (!clusterService || !memoryHandle) return;
    const daemon = getDaemon();
    const clusterRt = daemon.live.optInRuntimes.cluster;
    const memoryRt = daemon.live.optInRuntimes.memory;
    if (!clusterRt || !memoryRt) return;
    const localNodeId = clusterService.group.nodeId;
    const storePort: ReplicableMemoryStorePort = {
      exportReplicableMemories: (sinceLamportRev, opts) =>
        memoryRt.exportReplicableMemories(daemon.sink.db, sinceLamportRev, {
          scopes: opts?.scopes ?? ['global', 'project'],
          defaultOriginNodeId: localNodeId,
          redactionContext: buildDefaultExportRedactionContext({
            secretValues: daemon.secretValuesProvider(),
            profileValues: daemon.live.ownerProfileStore?.exportMaskValues() ?? [],
          }),
        }),
      ingestReplicatedMemory: (entry) =>
        memoryRt.ingestReplicatedMemory(daemon.sink.db, entry, {
          extraSecrets: daemon.secretValuesProvider(),
        }),
      ingestReplicatedTombstone: (tombstone) =>
        memoryRt.ingestReplicatedTombstone(daemon.sink.db, tombstone),
    };
    memoryBridge = new clusterRt.MemoryReplicationBridge({
      store: storePort,
      localNodeId,
      allowedScopes: ['global', 'project'],
      nowFn: daemon.clockNow,
    });
    const unsubMem = memoryBridge.attachToGroup(clusterService.group);
    detachFns.push(unsubMem);
  };

  const onClusterReady = (svc: ClusterService | null): void => {
    clearDetachFns();
    clusterService = svc;
    jobLeaseManager = null;
    sessionReplication = null;
    memoryBridge = null;
    if (!svc) return;

    const daemon = getDaemon();
    const clusterRt = daemon.live.optInRuntimes.cluster;
    if (!clusterRt) return;
    jobLeaseManager = new clusterRt.ClusterJobLeaseManager(daemon.sink.db, {
      nowFn: daemon.clockNow,
      getExtraSecrets: daemon.secretValuesProvider,
    });
    sessionReplication = new clusterRt.SessionReplicationManager({
      localNodeId: svc.group.nodeId,
      localManagedPolicy: toClusterManagedPolicy(daemon),
      nowFn: daemon.clockNow,
    });

    detachFns.push(jobLeaseManager.attachToGroup(svc.group));
    detachFns.push(sessionReplication.attachToGroup(svc.group, (snap) => {
      // Propagate monotonic untrusted exposure + taint from replicated session deltas into local trackers
      if (snap.exposure.entries.length > 0 || snap.exposure.incomplete) {
        for (const entry of snap.exposure.entries) {
          daemon.exposure.record(snap.sessionId, 'mcp', `cluster-replica:${entry.origin}`);
        }
        if (snap.exposure.entries.length === 0 && snap.exposure.incomplete) {
          daemon.exposure.record(snap.sessionId, 'mcp', `cluster-replica:${snap.ownerNodeId}`);
        }
      }
      for (const src of snap.taintLedger.sources) {
        daemon.policy.taintLedger.recordRead(snap.sessionId, 'mcp', `cluster-replica:${src.origin}`, src.text);
      }
    }));
    detachFns.push(jobLeaseManager.onDelta(applyJobDeltaToLocalSession));
    detachFns.push(jobLeaseManager.onResult(applyJobResultToLocalSession));

    rebindMemoryBridge();
    syncLocalPowerState();
  };

  const onMemoryReady = (handle: MemoryModuleHandle | null): void => {
    memoryHandle = handle;
    if (clusterService && handle) {
      rebindMemoryBridge();
    } else {
      memoryBridge = null;
    }
  };

  const onWorkflowsReady = (engine: WorkflowEngine | null): void => {
    workflowsEngine = engine;
  };

  const onPowerReady = (mgr: PowerManager | null): void => {
    powerManager = mgr;
    syncLocalPowerState();
  };

  const resolveJobIdForFleetNode = (node: FleetProcessNode): string | undefined => {
    if (node.remoteSessionId) {
      const byRemote = jobIdByRemoteSessionId.get(node.remoteSessionId);
      if (byRemote) return byRemote;
    }
    if (node.sessionId) {
      const byLocal = jobIdByLocalSessionId.get(node.sessionId);
      if (byLocal) return byLocal;
      const leases = jobLeaseManager?.listLeases({ sessionId: node.sessionId, limit: 10 }) ?? [];
      const active = leases.find((l) => l.status === 'active' || l.status === 'paused');
      if (active) return active.jobId;
    }
    if (node.remoteSessionId && jobLeaseManager) {
      const leases = jobLeaseManager.listLeases({ sessionId: node.remoteSessionId, limit: 10 });
      const active = leases.find((l) => l.status === 'active' || l.status === 'paused');
      if (active) return active.jobId;
    }
    return undefined;
  };

  const handleRemoteFleetControl = async (
    node: FleetProcessNode,
    verb: FleetControlVerb,
    payload?: FleetRemoteControlPayload,
  ): Promise<boolean> => {
    if (!clusterService || !jobLeaseManager) {
      throw new Error(
        `Cannot forward "${verb}" to remote fleet node "${node.id}" on "${node.hostNodeId ?? 'unknown'}": mod-cluster is not active`,
      );
    }
    const action = mapFleetVerbToJobControlAction(verb);
    const jobId = resolveJobIdForFleetNode(node);
    if (!jobId) {
      throw new Error(
        `Cannot forward "${verb}" to remote fleet node "${node.id}": no active cluster job lease found`,
      );
    }
    const senderNodeId = clusterService.group.nodeId;
    const inGroup = clusterService.group.getStatus().inGroup;
    await jobLeaseManager.dispatchControl({
      jobId,
      senderNodeId,
      action,
      ...(payload?.text !== undefined ? { steerMessage: payload.text } : {}),
      reason: `fleet.${verb}`,
      ...(inGroup ? { meshSender: clusterService.group } : {}),
    });
    return true;
  };

  const selectTargetNode = (
    placement: NonNullable<SpawnDelegatedSessionRequest['placement']>,
    targetNodeId?: string,
  ): ClusterNodeRecord | null => {
    if (!clusterService) return null;
    const pinnedId = targetNodeId?.trim() || placement.nodeId?.trim();
    if (pinnedId) {
      const found = clusterService.coordinator.listNodes().find((n) => n.id === pinnedId);
      if (!found || !isClusterNodeAwake(found)) return null;
      return found;
    }
    return clusterService.coordinator.routeJob({
      requiredCapabilities: placement.requiredCapabilities,
      isNodeAwake: (nid) => {
        const rec = clusterService?.coordinator.listNodes().find((n) => n.id === nid);
        return rec ? isClusterNodeAwake(rec) : true;
      },
    });
  };

  const trySpawnRemoteDelegatedSession: DaemonClusterBridges['trySpawnRemoteDelegatedSession'] = async (req) => {
    const targetNodeId = req.targetNodeId?.trim();
    const placement = req.placement;
    if (!targetNodeId && !placement) {
      return null;
    }
    const effectivePlacement = {
      ...(placement ?? {}),
      ...(targetNodeId ? { nodeId: targetNodeId } : {}),
    };
    const fallbackLocal = effectivePlacement.fallbackLocal !== false && !targetNodeId;
    const daemon = getDaemon();

    if (!clusterService || !jobLeaseManager) {
      if (fallbackLocal) return null;
      throw new Error('Remote subagent placement requested, but mod-cluster is not enabled');
    }

    const targetNode = selectTargetNode(effectivePlacement, targetNodeId);
    if (!targetNode) {
      if (fallbackLocal) return null;
      throw new Error(
        targetNodeId
          ? `Target cluster worker node "${targetNodeId}" is offline, draining, or not awake`
          : 'No online awake cluster worker satisfies requiredCapabilities for delegate.spawn',
      );
    }

    // Compute worker ceiling intersection before dispatching remotely
    const parent = req.parentSessionId ? daemon.sink.getSession(req.parentSessionId) : undefined;
    const project = daemon.resolveTargetProject(req.projectId ?? parent?.projectId, 'spawn remote delegated subagent');
    const parsedDriver = req.driverId ? DriverIdSchema.safeParse(req.driverId) : undefined;
    if (parsedDriver && !parsedDriver.success) {
      throw new Error(`Invalid driverId for remote delegate: "${req.driverId}"`);
    }
    const effectiveDriver: DriverId = parsedDriver?.data ?? daemon.sink.getSetting<DriverId>('drivers.default', 'native');
    daemon.assertDriverAllowedByManagedPolicy(effectiveDriver);

    const hostMode = daemon.policy.clampPermissionMode(
      daemon.sink.getSetting<PermissionMode>('permissions.mode', 'jev-decides'),
    );
    const parentCeiling = req.parentSessionId ? readSessionCeiling(daemon.sink, req.parentSessionId)?.permissionCeiling : undefined;
    const caller = requestPrincipalStorage.getStore();
    const callerCeiling = getEffectivePrincipalPermissionCeiling(caller);
    let jobCeiling: PermissionMode = hostMode;
    if (parentCeiling) {
      jobCeiling = intersectPermissionModes(jobCeiling, parentCeiling);
    }
    if (callerCeiling) {
      jobCeiling = intersectPermissionModes(jobCeiling, callerCeiling);
    }
    const clusterRt = daemon.live.optInRuntimes.cluster;
    if (!clusterRt) return null;
    const { effectiveMode } = clusterRt.computeEffectiveSessionPermissionMode({
      workerMode: hostMode,
      jobCeiling,
      originPolicy: toClusterManagedPolicy(daemon),
      workerPolicy: toClusterManagedPolicy(daemon),
    });

    const safeTitle = redactLocalText(req.title, daemon.secretValuesProvider());
    const safePrompt = redactLocalText(req.prompt, daemon.secretValuesProvider());
    const child = daemon.engine.createSession({
      projectId: project.id,
      ...(req.parentSessionId ? { parentSessionId: req.parentSessionId } : {}),
      title: safeTitle,
      driverId: effectiveDriver,
      ...(req.model ? { model: req.model } : {}),
    });
    req.onSessionCreated?.(child.id);
    if (req.parentSessionId) {
      daemon.exposure.inherit(req.parentSessionId, child.id);
      daemon.policy.taintLedger.inherit(req.parentSessionId, child.id);
      if (daemon.isPeerExposed(req.parentSessionId)) {
        daemon.markPeerExposed(child.id);
      }
      if (daemon.isTriggerOrigin(req.parentSessionId)) {
        daemon.markTriggerOrigin(child.id, req.parentSessionId);
      }
    }
    if (isPeerPrincipal(caller)) {
      daemon.markPeerExposed(child.id);
    }
    daemon.narrowSessionCeiling(child.id, req.parentSessionId, { permissionMode: effectiveMode });
    applyNonOwnerPostureAndReclamp(daemon, child.id, caller, 'delegate.spawn', req.prompt);
    const parentDepth = req.parentSessionId ? (daemon.delegationDepth.get(req.parentSessionId) ?? 0) : 0;
    daemon.markDelegatedChild(child.id, parentDepth + 1);

    const jobId = `cjob_${randomUUID().slice(0, 12)}`;
    const remoteSessionId = `rsess_${randomUUID().slice(0, 12)}`;
    const ownerNodeId = clusterService.group.nodeId;
    const lease = jobLeaseManager.claimJob({
      jobId,
      sessionId: child.id,
      ownerNodeId,
      workerNodeId: targetNode.id,
    });

    const assistantMessageId = `rmsg_${randomUUID().slice(0, 12)}`;
    jobBindingsByJobId.set(jobId, {
      jobId,
      localSessionId: child.id,
      remoteSessionId,
      workerNodeId: targetNode.id,
      fencingEpoch: lease.fencingEpoch,
      assistantMessageId,
      effectiveMode,
      accumulatedContent: '',
    });
    jobIdByLocalSessionId.set(child.id, jobId);
    jobIdByRemoteSessionId.set(remoteSessionId, jobId);

    const claimFrame: JobClaimFrame = {
      kind: 'job.claim',
      jobId,
      sessionId: child.id,
      ownerNodeId,
      workerNodeId: targetNode.id,
      fencingEpoch: lease.fencingEpoch,
      leaseTtlMs: lease.leaseTtlMs,
      method: 'delegate.spawn',
      params: {
        remoteSessionId,
        title: safeTitle,
        prompt: safePrompt,
        driverId: effectiveDriver,
        ...(req.model ? { model: req.model } : {}),
        permissionCeiling: effectiveMode,
      },
      permissionCeiling: effectiveMode,
      issuedAt: daemon.clockNow(),
    };
    const inGroup = clusterService.group.getStatus().inGroup;
    if (inGroup) {
      clusterRt.sendMeshExecutionFrame(clusterService.group, claimFrame, targetNode.id);
    }

    if (sessionReplication) {
      const childExposures = daemon.exposure.get(child.id);
      const childExposureIncomplete = daemon.exposure.isIncomplete(child.id);
      const childTaintSources = daemon.policy.taintLedger.getSources(child.id);
      sessionReplication.upsertOwnedSession({
        sessionId: child.id,
        fencingEpoch: lease.fencingEpoch,
        workerMode: hostMode,
        jobCeiling: effectiveMode,
        originPolicy: toClusterManagedPolicy(daemon),
        exposure: childExposures.length > 0 || childExposureIncomplete
          ? {
              entries: childExposures.map((e) => ({ surface: e.surface, origin: e.origin, at: e.at })),
              incomplete: childExposureIncomplete,
            }
          : clusterRt.emptyExposureState(),
        taintLedger: childTaintSources.length > 0 || daemon.policy.taintLedger.isIncomplete(child.id)
          ? {
              sources: childTaintSources.map((s) => ({
                id: s.id,
                surface: s.surface,
                origin: s.origin,
                text: s.text,
                recordedAt: s.recordedAt,
              })),
              incomplete: daemon.policy.taintLedger.isIncomplete(child.id),
            }
          : clusterRt.emptyTaintState(),
        lastEventSeq: daemon.sink.getCurrentSeq(),
      });
      if (inGroup) {
        sessionReplication.publishDelta(clusterService.group, child.id, targetNode.id);
      }
    }

    daemon.fleet.upsertNode({
      id: `sub_${child.id}`,
      ...(req.parentSessionId ? { parentId: `session:${req.parentSessionId}` } : {}),
      sessionId: child.id,
      kind: 'subagent',
      driverId: effectiveDriver,
      label: safeTitle,
      status: 'running',
      isBackgroundService: false,
      hostNodeId: targetNode.id,
      remoteSessionId,
      fencingToken: lease.fencingEpoch,
    });

    const now = daemon.clockNow();
    daemon.sink.commit([{
      sessionId: child.id,
      event: {
        type: 'session.updated',
        session: { ...child, status: 'running', updatedAt: now },
      },
    }]);

    return {
      sessionId: child.id,
      status: 'running',
      summary: safeTitle,
      hostNodeId: targetNode.id,
      remoteSessionId,
      fencingToken: lease.fencingEpoch,
    };
  };

  const createWorkflowRemoteStepExecutor = (): WorkflowRemoteStepExecutor<WorkflowStepDef, WorkflowStepRunContext> => ({
    selectNode: ({ placement, excludeNodeIds, minFencingToken }) => {
      if (!clusterService) return null;
      const pinnedId = placement.nodeId?.trim();
      let chosen: ClusterNodeRecord | null = null;
      if (pinnedId) {
        if (excludeNodeIds.includes(pinnedId)) return null;
        const found = clusterService.coordinator.listNodes().find((n) => n.id === pinnedId);
        chosen = found && isClusterNodeAwake(found) ? found : null;
      } else {
        chosen = clusterService.coordinator.routeJob({
          requiredCapabilities: placement.requiredCapabilities,
          excludeNodeIds,
          isNodeAwake: (nid) => {
            const rec = clusterService?.coordinator.listNodes().find((n) => n.id === nid);
            return rec ? isClusterNodeAwake(rec) : true;
          },
        });
      }
      if (!chosen) return null;
      return {
        nodeId: chosen.id,
        fencingToken: Math.max(1, minFencingToken),
      };
    },
    executeRemoteStep: async ({ runId, step, nodeId, fencingToken, priorOutputs, signal }) => {
      const daemon = getDaemon();
      const makeDisconnectError = (nId: string, token: number, msg: string): Error => {
        const Ctor = daemon.live.optInRuntimes.workflows?.RemoteWorkerDisconnectedError;
        return Ctor ? new Ctor(nId, token, msg) : new Error(msg);
      };
      const clusterRt = daemon.live.optInRuntimes.cluster;
      if (!clusterService || !jobLeaseManager || !clusterRt) {
        throw makeDisconnectError(nodeId, fencingToken, 'mod-cluster is unavailable');
      }
      const jobId = `wf_${runId}_${step.id}_${fencingToken}`;
      const ownerNodeId = clusterService.group.nodeId;
      const lease = jobLeaseManager.claimJob({
        jobId,
        sessionId: `workflow:${runId}`,
        ownerNodeId,
        workerNodeId: nodeId,
        minFencingEpoch: fencingToken,
      });

      const workerToken = clusterRt.getWorkerAuthToken(
        {
          get: (k) => daemon.secrets.get(k) ?? null,
          set: () => { throw new Error('Read-only worker secret adapter'); },
          delete: () => false,
        },
        nodeId,
      );

      if (workerToken) {
        const claimedNode = clusterService.coordinator.listNodes().find((n) => n.id === nodeId);
        if (!claimedNode || !isClusterNodeAwake(claimedNode)) {
          throw makeDisconnectError(
            nodeId,
            lease.fencingEpoch,
            `Claimed cluster worker node "${nodeId}" is offline or unavailable`,
          );
        }
        const errorSecrets = [...daemon.secretValuesProvider(), workerToken];
        try {
          const resolved = await resolveSafeServiceDestination(
            claimedNode.endpoint,
            `cluster node "${claimedNode.label}" endpoint`,
          );
          if (resolved.url.protocol === 'http:') {
            const isPrivateTarget = resolved.addresses.length > 0
              ? resolved.addresses.every((addr) => isRestrictedHost(addr) && !isCloudMetadataHost(addr))
              : isRestrictedHost(resolved.url.hostname) && !isCloudMetadataHost(resolved.url.hostname);
            if (!isPrivateTarget) {
              throw new Error(
                `Refusing to send cluster bearerToken over cleartext http:// to public host "${resolved.url.hostname}"; use https://`,
              );
            }
          }
          const basePath = resolved.url.pathname.replace(/\/+$/, '');
          const targetUrl = new URL(`${resolved.url.origin}${basePath}/api/rpc`);
          const resp = await pinnedHttpRequestAnyAddress(targetUrl, resolved.addresses, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${workerToken}`,
            },
            body: JSON.stringify({
              method: 'workflows.executeStep',
              params: {
                runId,
                stepId: step.id,
                stepName: step.name,
                prompt: step.prompt,
                priorOutputs,
                fencingEpoch: lease.fencingEpoch,
              },
            }),
            signal: signal ?? AbortSignal.timeout(20_000),
          });
          if (!resp.ok) {
            throw new Error(`Cluster worker "${claimedNode.id}" returned HTTP ${resp.status}`);
          }
          const parsedResp = await readBoundedJsonStrict(resp, 2 * 1024 * 1024, 'Cluster workflow step response');
          const resultPayload =
            parsedResp && typeof parsedResp === 'object' && 'result' in parsedResp
              ? (parsedResp as { readonly result?: unknown }).result
              : parsedResp;
          jobLeaseManager.completeJob({
            kind: 'job.result',
            jobId,
            sessionId: `workflow:${runId}`,
            workerNodeId: nodeId,
            fencingEpoch: lease.fencingEpoch,
            ok: true,
            result: resultPayload,
            finishedAt: daemon.clockNow(),
          });
          return typeof resultPayload === 'string'
            ? resultPayload
            : JSON.stringify(resultPayload ?? '');
        } catch (err) {
          const safeMsg = redactLocalText(err instanceof Error ? err.message : String(err), errorSecrets);
          throw makeDisconnectError(nodeId, lease.fencingEpoch, safeMsg);
        }
      }

      if (!clusterService.group.getStatus().inGroup) {
        throw makeDisconnectError(
          nodeId,
          lease.fencingEpoch,
          'Cluster node is not in an active mesh group',
        );
      }

      // Mesh-based execution: emit job.claim and await fenced job.result or abort/disconnect
      return await new Promise<string>((resolveStep, rejectStep) => {
        if (signal?.aborted) {
          rejectStep(new Error('Workflow cancelled'));
          return;
        }
        const unsubResult = jobLeaseManager!.onResult((frame) => {
          if (frame.jobId !== jobId || frame.fencingEpoch !== lease.fencingEpoch) return;
          cleanup();
          if (frame.ok) {
            resolveStep(typeof frame.result === 'string' ? frame.result : JSON.stringify(frame.result ?? ''));
          } else {
            rejectStep(makeDisconnectError(nodeId, lease.fencingEpoch, frame.error ?? 'remote step failed'));
          }
        });
        const onAbort = (): void => {
          cleanup();
          rejectStep(new Error('Workflow cancelled'));
        };
        const cleanup = (): void => {
          unsubResult();
          signal?.removeEventListener('abort', onAbort);
        };
        signal?.addEventListener('abort', onAbort, { once: true });

        clusterRt.sendMeshExecutionFrame(
          clusterService!.group,
          {
            kind: 'job.claim',
            jobId,
            sessionId: `workflow:${runId}`,
            ownerNodeId,
            workerNodeId: nodeId,
            fencingEpoch: lease.fencingEpoch,
            leaseTtlMs: lease.leaseTtlMs,
            method: 'workflows.executeStep',
            params: { runId, stepId: step.id, stepName: step.name, prompt: step.prompt, priorOutputs },
            issuedAt: daemon.clockNow(),
          },
          nodeId,
        );
      });
    },
    releaseNode: ({ runId, stepId, nodeId, fencingToken, reason }) => {
      if (!clusterService || !jobLeaseManager) return;
      const jobId = `wf_${runId}_${stepId}_${fencingToken}`;
      const existing = jobLeaseManager.getLease(jobId);
      if (existing && (existing.status === 'active' || existing.status === 'paused')) {
        void jobLeaseManager.dispatchControl({
          jobId,
          senderNodeId: clusterService.group.nodeId,
          action: 'kill',
          reason: `workflow failover from ${nodeId}: ${reason}`,
          ...(clusterService.group.getStatus().inGroup ? { meshSender: clusterService.group } : {}),
        }).catch(() => {});
      }
    },
  });

  const publishMemoryDelta: DaemonClusterBridges['publishMemoryDelta'] = () => {
    if (!clusterService || !memoryBridge) {
      return { sent: false, exportedEntries: 0, exportedTombstones: 0 };
    }
    const res = memoryBridge.publishDelta(clusterService.group);
    return {
      sent: res.sent,
      exportedEntries: res.exportedEntries,
      exportedTombstones: res.exportedTombstones,
    };
  };

  const dispose = (): void => {
    clearDetachFns();
    jobBindingsByJobId.clear();
    jobIdByLocalSessionId.clear();
    jobIdByRemoteSessionId.clear();
    clusterService = null;
    memoryHandle = null;
    workflowsEngine = null;
    powerManager = null;
    jobLeaseManager = null;
    memoryBridge = null;
    sessionReplication = null;
  };

  return {
    getJobLeaseManager: () => jobLeaseManager,
    getMemoryReplicationBridge: () => memoryBridge,
    getSessionReplicationManager: () => sessionReplication,
    onClusterReady,
    onMemoryReady,
    onWorkflowsReady,
    onPowerReady,
    syncLocalPowerState,
    handleWorkerDisconnect,
    handleRemoteFleetControl,
    trySpawnRemoteDelegatedSession,
    createWorkflowRemoteStepExecutor,
    publishMemoryDelta,
    dispose,
  };
}
