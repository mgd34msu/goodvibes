import { createHash, randomUUID } from 'node:crypto';
import {
  DriverIdSchema,
  permissionModeToAutonomyLevel,
  type DriverId,
  type PermissionMode,
  type ProjectRecord,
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
  JobLeaseRecord,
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
import { redactKnownValues } from '@goodvibes/redaction';
import {
  isCloudMetadataHost,
  isRestrictedHost,
  pinnedHttpRequest,
  readBoundedJsonStrict,
  resolveSafeServiceDestination,
} from '@goodvibes/sandbox';
import { buildDefaultExportRedactionContext } from './auth-principals.ts';
import { JobsElsewhere, stepText, type AgentElsewhere } from './cluster-jobs-elsewhere.ts';
import { JobsHere } from './cluster-jobs-here.ts';
import { ProjectSearch } from './cluster-project-search.ts';
import type {
  DaemonContext,
  SpawnDelegatedSessionRequest,
  SpawnDelegatedSessionResult,
} from './daemon-context.ts';
import type { ClusterRuntimePort } from './opt-in-ports.ts';

export interface RunOnLeader {
  /** The session here that shows what is done there. */
  readonly sessionId: string;
  /** What the machine is called. */
  readonly label: string;
  /** Settles when the work is over there; rejects with what went wrong. */
  readonly ended: Promise<void>;
  readonly stop: () => void;
}

export interface DaemonClusterBridges {
  readonly getJobLeaseManager: () => ClusterJobLeaseManager | null;
  readonly getMemoryReplicationBridge: () => MemoryReplicationBridge | null;
  readonly getSessionReplicationManager: () => SessionReplicationManager | null;
  readonly onClusterReady: (svc: ClusterService | null) => void;
  readonly onMemoryReady: (handle: MemoryModuleHandle | null) => void;
  readonly onWorkflowsReady: (engine: WorkflowEngine | null) => void;
  readonly onPowerReady: (mgr: PowerManager | null) => void;
  readonly syncLocalPowerState: (overrideState?: ClusterNodePowerState) => void;
  /** Gives up what machines that are gone had to do, and returns those machines. */
  readonly reconcileStaleWorkers: () => readonly string[];
  readonly handleRemoteFleetControl: (
    node: FleetProcessNode,
    verb: FleetControlVerb,
    payload?: FleetRemoteControlPayload,
  ) => Promise<boolean>;
  /** Whether the agent of this session works on another machine. */
  readonly worksElsewhere: (sessionId: string) => boolean;
  /** Stops the agent of a session on the machine it works on; false when it works on none. */
  readonly stopElsewhere: (sessionId: string) => boolean;
  /** Whether a session here works, or worked, on a job of another machine. */
  readonly isJobOfAnother: (sessionId: string) => boolean;
  readonly trySpawnRemoteDelegatedSession: (
    req: SpawnDelegatedSessionRequest & { readonly onSessionCreated?: ((sessionId: string) => void) | undefined },
  ) => Promise<SpawnDelegatedSessionResult | null>;
  /**
   * Hands a run of a schedule to the machine that leads the group. Null when that one can't be reached or does not
   * have the project: nothing has begun there then, so the run belongs here.
   */
  readonly startOnLeader: (run: {
    readonly project: ProjectRecord;
    readonly title: string;
    readonly prompt: string;
    readonly signal: AbortSignal | undefined;
  }) => Promise<RunOnLeader | null>;
  readonly createWorkflowRemoteStepExecutor: () => WorkflowRemoteStepExecutor<WorkflowStepDef, WorkflowStepRunContext>;
  readonly publishMemoryDelta: () => {
    readonly sent: boolean;
    readonly exportedEntries: number;
    readonly exportedTombstones: number;
  };
  readonly dispose: () => void;
}

interface PendingJobClaimChunkTransfer {
  readonly transferId: string;
  readonly senderId: string;
  readonly totalChunks: number;
  readonly sha256: string;
  readonly createdAt: number;
  readonly chunks: Map<number, Buffer>;
  bytesReceived: number;
}

const MAX_CLAIM_CHUNK_BYTES = 12 * 1024;
const MAX_CLAIM_REASSEMBLED_BYTES = 4 * 1024 * 1024;
const CLAIM_CHUNK_TTL_MS = 30_000;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
/** A machine that is heard of all the time is told what it has missed only so often. */
const TELL_AGAIN_MS = 3_000;
const LEASE_RENEWAL_MS = 10_000;
/** The errors of a request that never got through. */
const UNSENT_CODES: ReadonlySet<unknown> = new Set([
  'ECONNREFUSED', 'ConnectionRefused', 'FailedToOpenSocket', 'EHOSTUNREACH', 'ENETUNREACH', 'EHOSTDOWN', 'EADDRNOTAVAIL',
]);

function isValidJobClaimFrame(value: unknown): value is JobClaimFrame {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return (
    r['kind'] === 'job.claim'
    && typeof r['jobId'] === 'string' && r['jobId'].trim().length > 0
    && typeof r['sessionId'] === 'string' && r['sessionId'].trim().length > 0
    && typeof r['ownerNodeId'] === 'string' && r['ownerNodeId'].trim().length > 0
    && typeof r['workerNodeId'] === 'string' && r['workerNodeId'].trim().length > 0
    && typeof r['fencingEpoch'] === 'number' && Number.isSafeInteger(r['fencingEpoch']) && r['fencingEpoch'] >= 1
    && typeof r['leaseTtlMs'] === 'number' && Number.isFinite(r['leaseTtlMs']) && r['leaseTtlMs'] > 0
    && typeof r['method'] === 'string' && r['method'].trim().length > 0
    && typeof r['issuedAt'] === 'number' && Number.isFinite(r['issuedAt'])
  );
}

export type ClusterBridgeDaemonPort = Pick<
  DaemonContext,
  | 'sink'
  | 'engine'
  | 'policy'
  | 'exposure'
  | 'registry'
  | 'fleet'
  | 'secrets'
  | 'managedPolicy'
  | 'clockNow'
  | 'assertDriverAllowedByManagedPolicy'
  | 'resolveTargetProject'
  | 'narrowSessionCeiling'
  | 'releaseDelegatedChild'
  | 'markDelegatedChild'
  | 'isTriggerOrigin'
  | 'markTriggerOrigin'
  | 'runPreSessionHooks'
  | 'delegationDepth'
> & {
  readonly live: Pick<DaemonContext['live'], 'daemonStopped' | 'optInRuntimes' | 'ownerProfileStore'>;
  readonly programActivities: Pick<DaemonContext['programActivities'], 'showElsewhere'>;
};

function toClusterManagedPolicy(daemon: Pick<DaemonContext, 'managedPolicy'>): ClusterManagedPolicy | null {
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

export function createDaemonClusterBridges(getDaemon: () => ClusterBridgeDaemonPort): DaemonClusterBridges {
  let clusterService: ClusterService | null = null;
  let memoryHandle: MemoryModuleHandle | null = null;
  let workflowsEngine: WorkflowEngine | null = null;
  let isWorkflowsEnding = false;
  let powerManager: PowerManager | null = null;

  let jobLeaseManager: ClusterJobLeaseManager | null = null;
  let jobsHere: JobsHere | null = null;
  let jobsElsewhere: JobsElsewhere | null = null;
  let projectSearch: ProjectSearch | null = null;
  let memoryBridge: MemoryReplicationBridge | null = null;
  let sessionReplication: SessionReplicationManager | null = null;

  const detachFns: Array<() => void> = [];
  const pendingClaimChunks = new Map<string, PendingJobClaimChunkTransfer>();

  const clearDetachFns = (): void => {
    jobsHere?.dispose();
    jobsHere = null;
    jobsElsewhere?.dispose();
    jobsElsewhere = null;
    projectSearch?.dispose();
    projectSearch = null;
    pendingClaimChunks.clear();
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
            profileValues: daemon.live.ownerProfileStore?.exportMaskValues() ?? [],
          }),
        }),
      ingestReplicatedMemory: (entry) => memoryRt.ingestReplicatedMemory(daemon.sink.db, entry),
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

  const ingestJobClaimChunk = (senderId: string, rawPayload: unknown): JobClaimFrame | null => {
    if (!rawPayload || typeof rawPayload !== 'object' || Array.isArray(rawPayload)) return null;
    const rec = rawPayload as Record<string, unknown>;
    if (rec['frameKind'] !== 'job.claim') return null;
    const transferId = typeof rec['transferId'] === 'string' ? rec['transferId'].trim() : '';
    const chunkSender = typeof rec['senderId'] === 'string' ? rec['senderId'] : '';
    const index = typeof rec['index'] === 'number' && Number.isSafeInteger(rec['index']) ? rec['index'] : -1;
    const totalChunks = typeof rec['totalChunks'] === 'number' && Number.isSafeInteger(rec['totalChunks']) ? rec['totalChunks'] : 0;
    const sha256 = typeof rec['sha256'] === 'string' ? rec['sha256'] : '';
    const dataBase64 = typeof rec['dataBase64'] === 'string' ? rec['dataBase64'] : '';
    if (!transferId || chunkSender !== senderId || index < 0 || totalChunks < 1 || index >= totalChunks || !SHA256_HEX_RE.test(sha256) || !dataBase64) {
      return null;
    }
    const now = getDaemon().clockNow();
    for (const [k, tx] of pendingClaimChunks.entries()) {
      if (now - tx.createdAt > CLAIM_CHUNK_TTL_MS) pendingClaimChunks.delete(k);
    }
    const decoded = Buffer.from(dataBase64, 'base64');
    if (decoded.byteLength === 0 || decoded.byteLength > MAX_CLAIM_CHUNK_BYTES) return null;
    const key = `${senderId}\0${transferId}`;
    let tx = pendingClaimChunks.get(key);
    if (!tx) {
      if (pendingClaimChunks.size >= 64) return null;
      tx = {
        transferId,
        senderId,
        totalChunks,
        sha256,
        createdAt: now,
        chunks: new Map<number, Buffer>(),
        bytesReceived: 0,
      };
      pendingClaimChunks.set(key, tx);
    } else if (tx.totalChunks !== totalChunks || tx.sha256 !== sha256) {
      pendingClaimChunks.delete(key);
      return null;
    }
    if (!tx.chunks.has(index)) {
      if (tx.bytesReceived + decoded.byteLength > MAX_CLAIM_REASSEMBLED_BYTES) {
        pendingClaimChunks.delete(key);
        return null;
      }
      tx.chunks.set(index, decoded);
      tx.bytesReceived += decoded.byteLength;
    }
    if (tx.chunks.size < tx.totalChunks) return null;
    pendingClaimChunks.delete(key);
    const ordered: Buffer[] = [];
    for (let i = 0; i < tx.totalChunks; i += 1) {
      const part = tx.chunks.get(i);
      if (!part) return null;
      ordered.push(part);
    }
    const full = Buffer.concat(ordered);
    if (createHash('sha256').update(full).digest('hex') !== tx.sha256) return null;
    try {
      const parsed: unknown = JSON.parse(full.toString('utf8'));
      return isValidJobClaimFrame(parsed) ? parsed : null;
    } catch {
      return null;
    }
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
    const leases = new clusterRt.ClusterJobLeaseManager(daemon.sink.db, { nowFn: daemon.clockNow });
    const here = new JobsHere(daemon, svc, clusterRt, leases);
    const elsewhere = new JobsElsewhere(daemon, svc, leases, () => workflowsEngine);
    const projects = new ProjectSearch(daemon, svc);
    jobLeaseManager = leases;
    jobsHere = here;
    jobsElsewhere = elsewhere;
    projectSearch = projects;
    sessionReplication = new clusterRt.SessionReplicationManager({
      localNodeId: svc.group.nodeId,
      localManagedPolicy: toClusterManagedPolicy(daemon),
      nowFn: daemon.clockNow,
    });

    // Before anything a machine says is held against the time this one has been away.
    detachFns.push(svc.group.onEnvelope((env) => {
      elsewhere.noticeOwnAbsence();
      if (env.kind === 'job.control') here.answerStop(env.senderId, env.payload);
      if (env.kind === 'job.heartbeat' && env.payload && typeof env.payload === 'object') {
        elsewhere.heardOf((env.payload as Record<string, unknown>)['jobId']);
      }
    }));
    detachFns.push(leases.attachToGroup(svc.group));
    detachFns.push(leases.onControl((frame) => here.control(frame)));
    const toldAt = new Map<string, number>();
    detachFns.push(svc.group.onPeerDisconnected((peerId) => {
      toldAt.delete(peerId);
      here.lost(peerId);
      projects.lost(peerId);
      elsewhere.show();
    }));
    detachFns.push(svc.group.onEnvelope((env) => {
      projects.receive(env);
      if (env.senderId) {
        try {
          svc.coordinator.heartbeat(env.senderId);
        } catch {
          // ignore if sender is not registered as a worker node
        }
        if (Date.now() - (toldAt.get(env.senderId) ?? 0) > TELL_AGAIN_MS) {
          toldAt.set(env.senderId, Date.now());
          here.reached(env.senderId);
          elsewhere.reached(env.senderId);
        }
      }
      const claim = env.kind === 'job.claim' ? env.payload
        : env.kind === 'mesh.frame.chunk' ? ingestJobClaimChunk(env.senderId, env.payload) : undefined;
      if (isValidJobClaimFrame(claim) && claim.ownerNodeId === env.senderId) void here.begin(claim);
    }));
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
      if (snap.taintLedger.incomplete) {
        daemon.policy.taintLedger.recordRead(snap.sessionId, 'mcp', `cluster-replica:${snap.ownerNodeId}`, '', { isPartial: true });
      }
    }));

    elsewhere.restore();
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
    isWorkflowsEnding = engine === null;
    jobsElsewhere?.show();
  };

  const onPowerReady = (mgr: PowerManager | null): void => {
    powerManager = mgr;
    syncLocalPowerState();
  };

  const handleRemoteFleetControl = async (
    node: FleetProcessNode,
    verb: FleetControlVerb,
    payload?: FleetRemoteControlPayload,
  ): Promise<boolean> => {
    if (!jobsElsewhere) {
      throw new Error(
        `Cannot forward "${verb}" to remote fleet node "${node.id}" on "${node.hostNodeId ?? 'unknown'}": mod-cluster is not active`,
      );
    }
    await jobsElsewhere.control(node, verb, payload?.text);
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
        if (!rec || !isClusterNodeAwake(rec)) return false;
        return clusterService ? clusterService.isPeerReachableOnMesh(nid) : false;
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

    if (!clusterService || !jobLeaseManager || !jobsElsewhere) {
      if (fallbackLocal) return null;
      throw new Error('Remote subagent placement requested, but mod-cluster is not enabled');
    }

    if (!clusterService.group.getStatus().inGroup) {
      if (fallbackLocal) return null;
      throw new Error('Cannot delegate to remote cluster worker: daemon is not in an active cluster mesh group');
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

    if (!clusterService.isPeerReachableOnMesh(targetNode.id)) {
      if (fallbackLocal) return null;
      throw new Error(
        `Cannot delegate to cluster worker "${targetNode.id}": worker is not connected on the cluster mesh`,
      );
    }

    const parent = req.parentSessionId ? daemon.sink.getSession(req.parentSessionId) : undefined;
    const project = daemon.resolveTargetProject(req.projectId ?? parent?.projectId, 'spawn remote delegated subagent');
    return placeAgent(targetNode.id, project, req);
  };

  /** Starts a session here whose agent works on another machine. */
  const placeAgent = (
    nodeId: string,
    project: ProjectRecord,
    req: Parameters<DaemonClusterBridges['trySpawnRemoteDelegatedSession']>[0],
    schedule?: { readonly projectIdThere: string; readonly onEnd: NonNullable<AgentElsewhere['onEnd']> },
  ): SpawnDelegatedSessionResult | null => {
    const daemon = getDaemon();
    if (!clusterService || !jobLeaseManager || !jobsElsewhere) return null;
    // Compute worker ceiling intersection before dispatching remotely
    const parsedDriver = req.driverId ? DriverIdSchema.safeParse(req.driverId) : undefined;
    if (parsedDriver && !parsedDriver.success) {
      throw new Error(`Invalid driverId for remote delegate: "${req.driverId}"`);
    }
    const effectiveDriver: DriverId = parsedDriver?.data ?? daemon.sink.getSetting<DriverId>('drivers.default', 'native');
    daemon.assertDriverAllowedByManagedPolicy(effectiveDriver);

    const hostMode = daemon.policy.clampPermissionMode(
      daemon.sink.getSetting<PermissionMode>('permissions.mode', 'jev-decides'),
    );
    const clusterRt = daemon.live.optInRuntimes.cluster;
    if (!clusterRt) return null;

    const child = daemon.engine.createSession({
      projectId: project.id,
      ...(req.parentSessionId ? { parentSessionId: req.parentSessionId, agent: true } : {}),
      title: req.title,
      driverId: effectiveDriver,
      ...(req.model ? { model: req.model } : {}),
    });
    req.onSessionCreated?.(child.id);
    if (req.parentSessionId) {
      daemon.exposure.inherit(req.parentSessionId, child.id);
      daemon.policy.taintLedger.inherit(req.parentSessionId, child.id);
      if (daemon.isTriggerOrigin(req.parentSessionId)) {
        daemon.markTriggerOrigin(child.id, req.parentSessionId);
      }
    }
    daemon.narrowSessionCeiling(child.id, req.parentSessionId);
    // Send the level the agent would have here, High and Medium apart
    const level = daemon.engine.getSessionOverrides(child.id);
    const { effectiveMode } = clusterRt.computeEffectiveSessionPermissionMode({
      workerMode: hostMode,
      jobCeiling: level?.permissionMode ?? hostMode,
      originPolicy: toClusterManagedPolicy(daemon),
      workerPolicy: toClusterManagedPolicy(daemon),
    });
    const effectiveAutonomy = daemon.policy.clampAutonomyLevel(
      level?.autonomyLevel
        ?? (level?.permissionMode ? permissionModeToAutonomyLevel(level.permissionMode) : daemon.sink.getAutonomyLevel()),
    );
    const parentDepth = req.parentSessionId ? (daemon.delegationDepth.get(req.parentSessionId) ?? 0) : 0;
    daemon.markDelegatedChild(child.id, parentDepth + 1);

    const jobId = `cjob_${randomUUID().slice(0, 12)}`;
    const ownerNodeId = clusterService.group.nodeId;
    const lease = jobLeaseManager.claimJob({
      jobId,
      sessionId: child.id,
      ownerNodeId,
      workerNodeId: nodeId,
    });
    const agent: AgentElsewhere = {
      jobId,
      sessionId: child.id,
      remoteSessionId: `rsess_${randomUUID().slice(0, 12)}`,
      nodeId,
      fencingEpoch: lease.fencingEpoch,
      messageId: `rmsg_${randomUUID().slice(0, 12)}`,
      text: '',
      isWaiting: false,
      isPaused: false,
      askedAt: 0,
      ...(schedule ? { onEnd: schedule.onEnd } : {}),
    };
    jobsElsewhere.begin(agent, req.title, req.parentSessionId ? `session:${req.parentSessionId}` : undefined);

    const claimFrame: JobClaimFrame = {
      kind: 'job.claim',
      jobId,
      sessionId: child.id,
      ownerNodeId,
      workerNodeId: nodeId,
      fencingEpoch: lease.fencingEpoch,
      leaseTtlMs: lease.leaseTtlMs,
      method: 'delegate.spawn',
      params: {
        remoteSessionId: agent.remoteSessionId,
        ...(schedule
          // It runs with the program and model that machine uses.
          ? { origin: 'schedule', projectId: schedule.projectIdThere }
          : { projectId: project.id, projectName: project.name, projectPath: project.path, driverId: effectiveDriver }),
        title: req.title,
        prompt: req.prompt,
        ...(req.model ? { model: req.model } : {}),
        permissionCeiling: effectiveMode,
        autonomyCeiling: effectiveAutonomy,
      },
      permissionCeiling: effectiveMode,
      issuedAt: daemon.clockNow(),
    };
    try {
      clusterRt.sendMeshExecutionFrame(clusterService.group, claimFrame, nodeId);
    } catch (err) {
      jobsElsewhere.couldNotBegin(agent, err instanceof Error ? err.message : String(err));
      throw err;
    }

    if (sessionReplication) {
      const childExposures = daemon.exposure.get(child.id);
      const childTaintSources = daemon.policy.taintLedger.getSources(child.id);
      sessionReplication.upsertOwnedSession({
        sessionId: child.id,
        fencingEpoch: lease.fencingEpoch,
        workerMode: hostMode,
        jobCeiling: effectiveMode,
        originPolicy: toClusterManagedPolicy(daemon),
        exposure: {
          entries: childExposures.map((e) => ({ surface: e.surface, origin: e.origin, at: e.at })),
          incomplete: false,
        },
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
      try {
        sessionReplication.publishDelta(clusterService.group, child.id, nodeId);
      } catch {
        // The agent has begun there already.
      }
    }

    return {
      sessionId: child.id,
      status: 'running',
      summary: req.title,
      hostNodeId: nodeId,
      remoteSessionId: agent.remoteSessionId,
      fencingToken: lease.fencingEpoch,
    };
  };

  const startOnLeader: DaemonClusterBridges['startOnLeader'] = async ({ project, title, prompt, signal }) => {
    const svc = clusterService;
    const elsewhere = jobsElsewhere;
    const nodeId = svc?.group.roles.holder('automation');
    if (!svc || !elsewhere || !projectSearch || !nodeId || nodeId === svc.group.nodeId || !svc.isPeerReachableOnMesh(nodeId)) return null;
    const node = svc.coordinator.listNodes().find((n) => n.id === nodeId);
    if (node && !isClusterNodeAwake(node)) return null;
    // One that has just gone to sleep does not answer, so nothing is handed to it.
    const projectIdThere = await projectSearch.find(nodeId, project, signal);
    if (!projectIdThere || signal?.aborted || clusterService !== svc || !svc.isPeerReachableOnMesh(nodeId)) return null;
    const { promise: ended, resolve, reject } = Promise.withResolvers<void>();
    ended.catch(() => {});
    let sessionId: string | undefined;
    try {
      placeAgent(nodeId, project, { title, prompt, onSessionCreated: (id) => { sessionId = id; } }, {
        projectIdThere,
        onEnd: (failure) => {
          if (failure === undefined) resolve();
          else reject(new Error(failure));
        },
      });
    } catch {
      // It did not leave this machine, so it can run here.
      if (sessionId) getDaemon().engine.deleteSession(sessionId);
      return null;
    }
    if (!sessionId) return null;
    const placedId = sessionId;
    return { sessionId: placedId, label: elsewhere.labelOf(nodeId), ended, stop: () => { elsewhere.stop(placedId); } };
  };

  const stepJobId = (runId: string, stepId: string, fencingToken: number): string => `wf_${runId}_${stepId}_${fencingToken}`;

  const mayStopSteps = (): boolean => !getDaemon().live.daemonStopped && !isWorkflowsEnding;

  const workerTokenOf = (clusterRt: ClusterRuntimePort, nodeId: string): string | null =>
    clusterRt.getWorkerAuthToken(
      {
        get: (k) => getDaemon().secrets.get(k) ?? null,
        set: () => { throw new Error('Read-only worker secret adapter'); },
        delete: () => false,
      },
      nodeId,
    );

  /** Runs a step on a machine whose access token was set by hand, over HTTP. */
  const runStepOverHttp = async (input: {
    readonly svc: ClusterService;
    readonly leases: ClusterJobLeaseManager;
    readonly elsewhere: JobsElsewhere;
    readonly lease: JobLeaseRecord;
    readonly token: string;
    readonly params: Readonly<Record<string, unknown>>;
    readonly signal: AbortSignal | undefined;
    readonly unreached: (message: string) => Error;
  }): Promise<string> => {
    const { svc, leases, elsewhere, lease, token } = input;
    const node = svc.coordinator.listNodes().find((n) => n.id === lease.workerNodeId);
    if (!node || !isClusterNodeAwake(node)) {
      throw input.unreached(`Claimed cluster worker node "${lease.workerNodeId}" is offline or unavailable`);
    }
    const unreached = (err: unknown): Error =>
      input.unreached(redactKnownValues(err instanceof Error ? err.message : String(err), [token]));
    let url: URL;
    let addresses: readonly string[];
    try {
      const resolved = await resolveSafeServiceDestination(node.endpoint, `cluster node "${node.label}" endpoint`);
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
      url = new URL(`${resolved.url.origin}${resolved.url.pathname.replace(/\/+$/, '')}/api/rpc`);
      addresses = resolved.addresses;
    } catch (err) {
      throw unreached(err);
    }
    const signal = input.signal ?? AbortSignal.timeout(20_000);
    const lost = (): Error => (signal.aborted && input.signal ? new Error('Workflow cancelled') : elsewhere.stepLost(lease, false));
    const renewal = setInterval(() => {
      leases.renewHeartbeat({ jobId: lease.jobId, workerNodeId: lease.workerNodeId, fencingEpoch: lease.fencingEpoch });
    }, LEASE_RENEWAL_MS);
    try {
      let resp: Response | undefined;
      let unsent: unknown = new Error(`No address is known for "${node.label}"`);
      for (const address of addresses) {
        try {
          resp = await pinnedHttpRequest(url, address, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
            body: JSON.stringify({ method: 'workflows.executeStep', params: { ...input.params, fencingEpoch: lease.fencingEpoch } }),
            signal,
          });
          break;
        } catch (err) {
          // Only a request that never got through may go to the next address, or the step would run twice.
          if (!UNSENT_CODES.has((err as { readonly code?: unknown } | undefined)?.code)) throw lost();
          unsent = err;
        }
      }
      if (!resp) throw unreached(unsent);
      if (resp.status === 401) throw unreached(new Error(`Cluster worker "${node.id}" returned HTTP 401`));
      if (!resp.ok) throw new Error(`Cluster worker "${node.id}" returned HTTP ${resp.status}`);
      let answer: unknown;
      try {
        answer = await readBoundedJsonStrict(resp, 2 * 1024 * 1024, 'Cluster workflow step response');
      } catch {
        throw lost();
      }
      const result = answer && typeof answer === 'object' && 'result' in answer ? answer.result : answer;
      endLease(leases, lease, { ok: true, result });
      return stepText(result);
    } catch (err) {
      // What the end of GoodVibes cuts off is looked at when it runs again.
      if (mayStopSteps()) endLease(leases, lease, { ok: false, error: err instanceof Error ? err.message : String(err) });
      throw err;
    } finally {
      clearInterval(renewal);
    }
  };

  const endLease = (
    leases: ClusterJobLeaseManager,
    lease: JobLeaseRecord,
    end: { readonly ok: boolean; readonly result?: unknown; readonly error?: string | undefined },
  ): void => {
    leases.completeJob({
      kind: 'job.result',
      jobId: lease.jobId,
      sessionId: lease.sessionId,
      workerNodeId: lease.workerNodeId,
      fencingEpoch: lease.fencingEpoch,
      ...end,
      finishedAt: getDaemon().clockNow(),
    });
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
    executeRemoteStep: async ({ runId, step, nodeId, fencingToken, priorOutputs, signal, context }) => {
      const daemon = getDaemon();
      const unreached = (message: string): Error => {
        const Ctor = daemon.live.optInRuntimes.workflows?.RemoteWorkerDisconnectedError;
        return Ctor ? new Ctor(nodeId, fencingToken, message) : new Error(message);
      };
      const clusterRt = daemon.live.optInRuntimes.cluster;
      if (!clusterService || !jobLeaseManager || !jobsElsewhere || !clusterRt) {
        throw unreached('mod-cluster is unavailable');
      }
      const svc = clusterService;
      const leases = jobLeaseManager;
      const elsewhere = jobsElsewhere;
      const token = workerTokenOf(clusterRt, nodeId);
      if (!token && !svc.isPeerReachableOnMesh(nodeId)) {
        throw unreached(`${elsewhere.labelOf(nodeId)} is not connected`);
      }
      let wfProject: { readonly id: string; readonly name: string; readonly path: string } | undefined;
      try {
        const explicitProjId = context?.projectId?.trim();
        if (explicitProjId) {
          wfProject = daemon.sink.listProjects().find((p) => p.id === explicitProjId)
            ?? daemon.resolveTargetProject(explicitProjId, `dispatch remote workflow step "${step.id}"`);
        } else {
          const allProjects = daemon.sink.listProjects();
          if (allProjects.length === 1) {
            wfProject = allProjects[0];
          }
        }
      } catch {
        // Best-effort project lookup; forward context.projectId below if present
      }
      const params = {
        runId,
        stepId: step.id,
        stepName: step.name,
        ...(step.kind && step.kind !== 'approval' ? { kind: step.kind } : {}),
        prompt: step.prompt,
        ...(step.toolName ? { toolName: step.toolName } : {}),
        ...(step.toolInput ? { toolInput: step.toolInput } : {}),
        ...(wfProject?.id ?? context?.projectId ? { projectId: wfProject?.id ?? context?.projectId } : {}),
        ...(wfProject?.name ? { projectName: wfProject.name } : {}),
        ...(wfProject?.path ? { projectPath: wfProject.path } : {}),
        ...(step.timeoutMs !== undefined ? { timeoutMs: step.timeoutMs } : {}),
        priorOutputs,
      };
      if (signal?.aborted) throw new Error('Workflow cancelled');
      const lease = leases.claimJob({
        jobId: stepJobId(runId, step.id, fencingToken),
        sessionId: `workflow:${runId}`,
        ownerNodeId: svc.group.nodeId,
        workerNodeId: nodeId,
        minFencingEpoch: fencingToken,
      });
      if (token) return runStepOverHttp({ svc, leases, elsewhere, lease, token, params, signal, unreached });

      const outcome = elsewhere.awaitStep(lease, signal, context?.onWaiting, mayStopSteps);
      try {
        clusterRt.sendMeshExecutionFrame(
          svc.group,
          {
            kind: 'job.claim',
            jobId: lease.jobId,
            sessionId: lease.sessionId,
            ownerNodeId: lease.ownerNodeId,
            workerNodeId: nodeId,
            fencingEpoch: lease.fencingEpoch,
            leaseTtlMs: lease.leaseTtlMs,
            method: 'workflows.executeStep',
            params,
            issuedAt: daemon.clockNow(),
          },
          nodeId,
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        endLease(leases, lease, { ok: false, error: message });
        await outcome.catch(() => {});
        throw unreached(message);
      }
      return outcome;
    },
    resumeRemoteStep: ({ runId, stepId, nodeId, fencingToken, signal, context }) => {
      const clusterRt = getDaemon().live.optInRuntimes.cluster;
      if (!jobLeaseManager || !jobsElsewhere || !clusterRt) {
        return Promise.reject(Object.assign(
          new Error('This step had begun on another machine, and the link between the machines is turned off now. It may be done there in part or in full, so it was not run again.'),
          { code: 'REMOTE_STEP_LOST' },
        ));
      }
      const lease = jobLeaseManager.getLease(stepJobId(runId, stepId, fencingToken));
      if (!lease) return undefined;
      if (lease.status === 'completed') return Promise.resolve(stepText(lease.result));
      if (lease.status === 'failed') return Promise.reject(new Error(lease.error ?? 'The step failed there.'));
      const hasToken = workerTokenOf(clusterRt, nodeId) !== null;
      if (hasToken || (lease.status !== 'active' && lease.status !== 'paused')) {
        return Promise.reject(jobsElsewhere.stepLost(lease, !hasToken));
      }
      return jobsElsewhere.awaitStep(lease, signal, context.onWaiting, mayStopSteps);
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
    reconcileStaleWorkers: () => jobsElsewhere?.sweep() ?? [],
    handleRemoteFleetControl,
    worksElsewhere: (sessionId) => jobsElsewhere?.has(sessionId) === true,
    stopElsewhere: (sessionId) => jobsElsewhere?.stop(sessionId) === true,
    isJobOfAnother: (sessionId) => jobLeaseManager?.isWorkerSession(sessionId) === true,
    trySpawnRemoteDelegatedSession,
    startOnLeader,
    createWorkflowRemoteStepExecutor,
    publishMemoryDelta,
    dispose,
  };
}
