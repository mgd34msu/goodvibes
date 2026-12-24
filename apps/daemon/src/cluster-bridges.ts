import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import {
  AutonomyLevelSchema,
  DriverIdSchema,
  PermissionModeSchema,
  permissionModeToAutonomyLevel,
  unrefTimer,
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
  JobControlFrame,
  JobDeltaFrame,
  JobHeartbeatFrame,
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
import { buildDefaultExportRedactionContext, stepSessionStorage } from './auth-principals.ts';
import type {
  DaemonContext,
  SpawnDelegatedSessionRequest,
  SpawnDelegatedSessionResult,
} from './daemon-context.ts';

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
  readonly reconcileStaleWorkers: () => readonly string[];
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
  /** Set while the job waits for an answer on its machine. */
  isWaiting?: boolean | undefined;
}

interface ActiveWorkerJob {
  readonly key: string;
  readonly jobId: string;
  readonly sessionId: string;
  readonly ownerNodeId: string;
  readonly fencingEpoch: number;
  readonly abortController: AbortController;
  localSessionId?: string | undefined;
  heartbeatTimer?: ReturnType<typeof setInterval> | undefined;
  unsubSink?: (() => void) | undefined;
  unsubQuestions?: (() => void) | undefined;
  finished: boolean;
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
  | 'secretValuesProvider'
  | 'assertDriverAllowedByManagedPolicy'
  | 'resolveTargetProject'
  | 'narrowSessionCeiling'
  | 'releaseDelegatedChild'
  | 'markDelegatedChild'
  | 'isTriggerOrigin'
  | 'markTriggerOrigin'
  | 'delegationDepth'
> & {
  readonly live: Pick<DaemonContext['live'], 'daemonStopped' | 'optInRuntimes' | 'ownerProfileStore'>;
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

function resolveWorkerProjectForClusterJob(
  daemon: ClusterBridgeDaemonPort,
  identity: {
    readonly projectId?: string | undefined;
    readonly projectPath?: string | undefined;
    readonly projectName?: string | undefined;
  },
  contextLabel: string,
): { readonly id: string; readonly name: string; readonly path: string } {
  const projects = daemon.sink.listProjects();
  if (projects.length === 0) {
    return daemon.resolveTargetProject(identity.projectId, contextLabel);
  }
  const wantId = identity.projectId?.trim() || undefined;
  const wantPath = identity.projectPath?.trim() ? resolve(identity.projectPath.trim()) : undefined;
  const wantName = identity.projectName?.trim() || undefined;
  const hasIdentity = Boolean(wantId || wantPath || wantName);

  // 1. Exact projectId match
  if (wantId) {
    const byId = projects.find((p) => p.id === wantId);
    if (byId) return byId;
  }
  // 2. Normalized projectPath match
  if (wantPath) {
    const byPath = projects.find((p) => resolve(p.path) === wantPath);
    if (byPath) return byPath;
  }
  // 3. Exact projectName match (fail closed if ambiguous across multiple local projects)
  if (wantName) {
    const byName = projects.filter((p) => p.name === wantName);
    if (byName.length === 1) return byName[0]!;
    if (byName.length > 1) {
      throw new Error(
        `Cannot ${contextLabel}: multiple worker projects match claimed projectName "${wantName}"; specify a matching projectId or projectPath`,
      );
    }
  }
  // 4. Single-project worker succeeds cleanly (including backward compatibility when an older owner omits project fields)
  if (projects.length === 1) {
    return projects[0]!;
  }
  // 5. Multi-project worker with no matching project -> fail closed (never fall back to most recently updated session's project)
  if (hasIdentity) {
    const described = [
      wantId ? `projectId="${wantId}"` : null,
      wantPath ? `projectPath="${wantPath}"` : null,
      wantName ? `projectName="${wantName}"` : null,
    ].filter(Boolean).join(', ');
    throw new Error(
      `Cannot ${contextLabel}: none of the worker's ${projects.length} registered projects match claimed project identity (${described})`,
    );
  }
  throw new Error(
    `Cannot ${contextLabel}: worker has ${projects.length} registered projects and claimed job omitted project identity (projectId/projectPath/projectName)`,
  );
}

export function createDaemonClusterBridges(getDaemon: () => ClusterBridgeDaemonPort): DaemonClusterBridges {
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
  const activeWorkerJobsByKey = new Map<string, ActiveWorkerJob>();
  const activeWorkerJobsByJobId = new Map<string, ActiveWorkerJob>();
  const pendingClaimChunks = new Map<string, PendingJobClaimChunkTransfer>();

  const cleanupWorkerJob = (job: ActiveWorkerJob): void => {
    if (job.heartbeatTimer !== undefined) {
      clearInterval(job.heartbeatTimer);
      job.heartbeatTimer = undefined;
    }
    if (job.unsubSink) {
      try {
        job.unsubSink();
      } catch {
        // ignore
      }
      job.unsubSink = undefined;
    }
    job.unsubQuestions?.();
    job.unsubQuestions = undefined;
    activeWorkerJobsByKey.delete(job.key);
    if (activeWorkerJobsByJobId.get(job.jobId) === job) {
      activeWorkerJobsByJobId.delete(job.jobId);
    }
  };

  const cleanupAllWorkerJobs = (): void => {
    for (const job of [...activeWorkerJobsByKey.values()]) {
      job.finished = true;
      try {
        job.abortController.abort();
      } catch {
        // ignore
      }
      cleanupWorkerJob(job);
    }
    pendingClaimChunks.clear();
  };

  const clearDetachFns = (): void => {
    cleanupAllWorkerJobs();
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

  const waitNotice = (nodeId: string): string => {
    const label = clusterService?.coordinator.listNodes().find((n) => n.id === nodeId)?.label ?? nodeId;
    return `Waits for your answer on ${label}`;
  };

  /** A job that waits for an answer on its machine is shown as waiting here; the card stays there. */
  const showJobWaiting = (binding: RemoteDelegatedJobBinding, isWaiting: boolean): void => {
    if (isWaiting === (binding.isWaiting === true)) return;
    const daemon = getDaemon();
    if (daemon.live.daemonStopped || daemon.sink.isClosed()) return;
    binding.isWaiting = isWaiting;
    const notice = waitNotice(binding.workerNodeId);
    const now = daemon.clockNow();
    try {
      const session = daemon.sink.getSession(binding.localSessionId);
      if (!session || session.status === 'closed') return;
      daemon.sink.commit([{
        sessionId: session.id,
        event: {
          type: 'session.updated',
          session: { ...session, status: isWaiting ? 'waiting_approval' : 'running', updatedAt: now },
        },
      }]);
      if (isWaiting) {
        daemon.engine.addNote({ sessionId: session.id, id: `rwait_${binding.jobId}_${now}`, text: `${notice}.`, tone: 'plain' });
        daemon.fleet.setAttention(`sub_${session.id}`, { reason: 'approval', detail: notice });
      } else {
        daemon.fleet.clearAttention(`sub_${session.id}`);
      }
    } catch {
      // ignore if session deleted concurrently
    }
  };

  const applyJobHeartbeat = (beat: JobHeartbeatFrame): void => {
    const binding = jobBindingsByJobId.get(beat.jobId);
    if (binding?.fencingEpoch === beat.fencingEpoch) showJobWaiting(binding, beat.waitingForUser === true);
  };

  const handleWorkerDisconnect = (nodeId: string): void => {
    const trimmed = nodeId.trim();
    if (!trimmed) return;
    const daemon = getDaemon();
    const now = daemon.clockNow();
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
      showJobWaiting(binding, false);
      jobBindingsByJobId.delete(binding.jobId);
      jobIdByLocalSessionId.delete(binding.localSessionId);
      jobIdByRemoteSessionId.delete(binding.remoteSessionId);

      if (jobLeaseManager) {
        try {
          jobLeaseManager.completeJob({
            kind: 'job.result',
            jobId: binding.jobId,
            sessionId: binding.localSessionId,
            workerNodeId: trimmed,
            fencingEpoch: binding.fencingEpoch,
            ok: false,
            error: `Cluster worker "${trimmed}" disconnected`,
            finishedAt: now,
          });
        } catch {
          // Lease may already be expired/completed
        }
      }

      if (!daemon.live.daemonStopped && !daemon.sink.isClosed()) {
        const disconnectNotice = `[Remote worker "${trimmed}" disconnected before completing the delegated task]`;
        const finalText = binding.accumulatedContent
          ? `${binding.accumulatedContent}\n\n${disconnectNotice}`
          : disconnectNotice;
        try {
          daemon.sink.commit([{
            sessionId: binding.localSessionId,
            event: {
              type: 'message.upserted',
              message: {
                id: binding.assistantMessageId,
                sessionId: binding.localSessionId,
                role: 'assistant',
                content: finalText,
                deliveryState: 'failed',
                createdAt: now,
                updatedAt: now,
              },
            },
          }]);
        } catch {
          // ignore if session deleted concurrently
        }
        try {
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
        } catch {
          // ignore if session deleted concurrently
        }
      }

      try {
        daemon.fleet.finishNode(`sub_${binding.localSessionId}`, 'error', { allowOverwritePaused: true });
      } catch {
        // ignore
      }
      try {
        daemon.releaseDelegatedChild(binding.localSessionId);
      } catch {
        // ignore
      }
    }
  };

  const reconcileStaleWorkers = (): readonly string[] => {
    if (!clusterService) return [];
    const disconnectedWorkers = new Set<string>();
    if (jobLeaseManager) {
      try {
        const expired = jobLeaseManager.reclaimExpiredLeases();
        for (const lease of expired) {
          disconnectedWorkers.add(lease.workerNodeId);
        }
      } catch {
        // ignore
      }
    }
    if (jobBindingsByJobId.size > 0) {
      try {
        const nodeStatusById = new Map(
          clusterService.coordinator.listNodes().map((n) => [n.id, n.online]),
        );
        for (const binding of jobBindingsByJobId.values()) {
          const online = nodeStatusById.get(binding.workerNodeId);
          if (online === false) {
            disconnectedWorkers.add(binding.workerNodeId);
          }
        }
      } catch {
        // ignore
      }
    }
    for (const workerId of disconnectedWorkers) {
      handleWorkerDisconnect(workerId);
    }
    return [...disconnectedWorkers];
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

    showJobWaiting(binding, false);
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

  const handleInboundWorkerJobControl = (frame: JobControlFrame): void => {
    const job = activeWorkerJobsByJobId.get(frame.jobId);
    if (!job || job.finished || job.fencingEpoch !== frame.fencingEpoch || job.ownerNodeId !== frame.senderNodeId) {
      return;
    }
    const daemon = getDaemon();
    if (daemon.live.daemonStopped || daemon.sink.isClosed()) return;
    if (frame.action === 'kill' || frame.action === 'interrupt') {
      job.abortController.abort();
      if (job.localSessionId) {
        try {
          daemon.engine.cancelTurn(job.localSessionId);
        } catch {
          // ignore if already idle
        }
      }
    } else if (frame.action === 'steer' && frame.steerMessage && job.localSessionId) {
      try {
        daemon.engine.sendMessage(job.localSessionId, frame.steerMessage, { explicitOwnerTurn: false });
      } catch {
        // ignore if session closed
      }
    }
  };

  const handleInboundJobClaim = async (svc: ClusterService, frame: JobClaimFrame): Promise<void> => {
    const daemon = getDaemon();
    const clusterRt = daemon.live.optInRuntimes.cluster;
    if (!clusterRt || daemon.live.daemonStopped || daemon.sink.isClosed()) return;
    if (frame.workerNodeId !== svc.group.nodeId) return;

    const jobKey = `${frame.jobId}:${frame.fencingEpoch}`;
    if (activeWorkerJobsByKey.has(jobKey)) return;

    const abortController = new AbortController();
    const job: ActiveWorkerJob = {
      key: jobKey,
      jobId: frame.jobId,
      sessionId: frame.sessionId,
      ownerNodeId: frame.ownerNodeId,
      fencingEpoch: frame.fencingEpoch,
      abortController,
      finished: false,
    };
    activeWorkerJobsByKey.set(jobKey, job);
    activeWorkerJobsByJobId.set(frame.jobId, job);

    // Record local lease on worker so fenced `job.control` frames from owner validate cleanly.
    if (jobLeaseManager) {
      try {
        jobLeaseManager.claimJob({
          jobId: frame.jobId,
          sessionId: frame.sessionId,
          ownerNodeId: frame.ownerNodeId,
          workerNodeId: svc.group.nodeId,
          leaseTtlMs: frame.leaseTtlMs,
          minFencingEpoch: frame.fencingEpoch,
        });
      } catch {
        // Non-fatal if lease already exists in local store (e.g. same-node loopback test)
      }
    }

    const sendFrameToOwner = (outFrame: JobHeartbeatFrame | JobDeltaFrame | JobResultFrame): void => {
      if (clusterService !== svc || !svc.group.getStatus().inGroup) return;
      try {
        clusterRt.sendMeshExecutionFrame(svc.group, outFrame, frame.ownerNodeId);
      } catch {
        // Best-effort send on disconnect
      }
    };

    const finishWorkerJob = (ok: boolean, result?: unknown, error?: string): void => {
      if (job.finished) return;
      job.finished = true;
      cleanupWorkerJob(job);
      const safeError = error !== undefined
        ? redactLocalText(error, daemon.secretValuesProvider())
        : undefined;
      sendFrameToOwner({
        kind: 'job.result',
        jobId: frame.jobId,
        sessionId: frame.sessionId,
        workerNodeId: svc.group.nodeId,
        fencingEpoch: frame.fencingEpoch,
        ok,
        ...(result !== undefined ? { result } : {}),
        ...(safeError !== undefined ? { error: safeError } : {}),
        finishedAt: daemon.clockNow(),
      });
    };

    /** The cards and secret requests of the job that wait here for an answer. */
    const openQuestions = new Set<string>();
    const sendHeartbeat = (): void => {
      sendFrameToOwner({
        kind: 'job.heartbeat',
        jobId: frame.jobId,
        workerNodeId: svc.group.nodeId,
        fencingEpoch: frame.fencingEpoch,
        leaseTtlMs: frame.leaseTtlMs,
        ...(openQuestions.size > 0 ? { waitingForUser: true as const } : {}),
        sentAt: daemon.clockNow(),
      });
    };
    const heartbeatIntervalMs = Math.max(1_000, Math.min(30_000, Math.floor(frame.leaseTtlMs / 3)));
    job.heartbeatTimer = setInterval(() => {
      if (job.finished || daemon.live.daemonStopped || daemon.sink.isClosed()) {
        cleanupWorkerJob(job);
        return;
      }
      sendHeartbeat();
    }, heartbeatIntervalMs);
    unrefTimer(job.heartbeatTimer);

    const jobSessionIds = new Set<string>();
    const isOfJob = (sessionId: string): boolean => {
      for (let id: string | undefined = sessionId; id; id = daemon.sink.getSession(id)?.parentSessionId) {
        if (jobSessionIds.has(id)) return true;
      }
      return false;
    };
    /** Follow what a session of the job, or an agent it started, asks here. */
    const watchQuestions = (sessionId: string): void => {
      if (job.finished) return;
      jobSessionIds.add(sessionId);
      job.unsubQuestions ??= daemon.sink.subscribe(({ event }) => {
        const asked = event.type === 'approval.requested' ? event.approval
          : event.type === 'secret_prompt.requested' ? event.prompt : undefined;
        const answered = event.type === 'approval.resolved' ? event.approval.id
          : event.type === 'secret_prompt.resolved' ? event.promptId : undefined;
        const wasWaiting = openQuestions.size > 0;
        if (asked && isOfJob(asked.sessionId)) openQuestions.add(asked.id);
        else if (answered) openQuestions.delete(answered);
        // The machine that sent the job hears at once; the next heartbeat repeats it.
        if (wasWaiting !== openQuestions.size > 0) sendHeartbeat();
      });
    };

    const paramsRec = frame.params && typeof frame.params === 'object' && !Array.isArray(frame.params)
      ? (frame.params as Record<string, unknown>)
      : {};

    try {
      if (frame.method === 'delegate.spawn') {
        const rawPrompt = typeof paramsRec['prompt'] === 'string' ? paramsRec['prompt'].trim() : '';
        if (!rawPrompt) {
          finishWorkerJob(false, undefined, 'Remote delegate.spawn job.claim is missing prompt');
          return;
        }
        const rawTitle = typeof paramsRec['title'] === 'string' && paramsRec['title'].trim()
          ? paramsRec['title'].trim()
          : `Cluster job ${frame.jobId}`;
        const rawProjectId = typeof paramsRec['projectId'] === 'string' && paramsRec['projectId'].trim()
          ? paramsRec['projectId'].trim()
          : undefined;
        const rawProjectPath = typeof paramsRec['projectPath'] === 'string' && paramsRec['projectPath'].trim()
          ? paramsRec['projectPath'].trim()
          : undefined;
        const rawProjectName = typeof paramsRec['projectName'] === 'string' && paramsRec['projectName'].trim()
          ? paramsRec['projectName'].trim()
          : undefined;
        const rawDriver = typeof paramsRec['driverId'] === 'string' && paramsRec['driverId'].trim()
          ? paramsRec['driverId'].trim()
          : undefined;
        const rawModel = typeof paramsRec['model'] === 'string' && paramsRec['model'].trim()
          ? paramsRec['model'].trim()
          : undefined;

        const parsedDriver = rawDriver ? DriverIdSchema.safeParse(rawDriver) : undefined;
        if (parsedDriver && !parsedDriver.success) {
          finishWorkerJob(false, undefined, `Invalid driverId for remote delegate: "${rawDriver}"`);
          return;
        }
        const effectiveDriver: DriverId = parsedDriver?.data ?? daemon.sink.getSetting<DriverId>('drivers.default', 'native');
        daemon.assertDriverAllowedByManagedPolicy(effectiveDriver);

        const sentMode = frame.permissionCeiling ?? paramsRec['permissionCeiling'];
        const permissionCeiling = sentMode === undefined ? undefined : PermissionModeSchema.catch('plan').parse(sentMode);
        const autonomyCeiling = AutonomyLevelSchema.safeParse(paramsRec['autonomyCeiling']).data;

        const project = resolveWorkerProjectForClusterJob(
          daemon,
          { projectId: rawProjectId, projectPath: rawProjectPath, projectName: rawProjectName },
          `execute remote cluster job "${frame.jobId}"`,
        );
        const safeTitle = redactLocalText(rawTitle, daemon.secretValuesProvider());
        const localSess = daemon.engine.createSession({
          projectId: project.id,
          title: safeTitle,
          driverId: effectiveDriver,
          ...(rawModel ? { model: rawModel } : {}),
        });
        job.localSessionId = localSess.id;
        watchQuestions(localSess.id);
        // The job runs at the level it has on the machine that sent it, or at this machine's when that is lower
        daemon.narrowSessionCeiling(localSess.id, undefined, {
          ...(permissionCeiling ? { permissionMode: permissionCeiling } : {}),
          ...(autonomyCeiling ? { autonomyLevel: autonomyCeiling } : {}),
        });

        let deltaSeq = 0;
        let sentAssistantLen = 0;
        job.unsubSink = daemon.sink.subscribe((env) => {
          if (job.finished) return;
          if (env.sessionId !== localSess.id && !(env.event.type === 'session.deleted' && env.event.sessionId === localSess.id)) {
            return;
          }
          const ev = env.event;
          if (ev.type === 'message.upserted' && ev.message.role === 'assistant') {
            const fullContent = ev.message.content;
            if (fullContent.length > sentAssistantLen) {
              const chunk = fullContent.slice(sentAssistantLen);
              sentAssistantLen = fullContent.length;
              deltaSeq += 1;
              sendFrameToOwner({
                kind: 'job.delta',
                jobId: frame.jobId,
                sessionId: frame.sessionId,
                workerNodeId: svc.group.nodeId,
                fencingEpoch: frame.fencingEpoch,
                seq: deltaSeq,
                deltaKind: 'text',
                content: redactLocalText(chunk, daemon.secretValuesProvider()),
                sentAt: daemon.clockNow(),
              });
            }
          } else if (ev.type === 'turn.completed') {
            finishWorkerJob(true, {
              output: redactLocalText(ev.content, daemon.secretValuesProvider()),
              exposed: daemon.exposure.isExposed(localSess.id),
            });
          } else if (ev.type === 'turn.failed') {
            finishWorkerJob(false, undefined, ev.error || 'Remote delegated turn failed');
          } else if (ev.type === 'turn.cancelled') {
            finishWorkerJob(false, undefined, 'Remote delegated turn cancelled');
          } else if (ev.type === 'session.deleted') {
            finishWorkerJob(false, undefined, 'Remote delegated session deleted');
          }
        });

        daemon.engine.sendMessage(localSess.id, rawPrompt, { explicitOwnerTurn: false });
        return;
      }

      if (frame.method === 'workflows.executeStep') {
        const rawWfProjectId = typeof paramsRec['projectId'] === 'string' && paramsRec['projectId'].trim()
          ? paramsRec['projectId'].trim()
          : undefined;
        const rawWfProjectPath = typeof paramsRec['projectPath'] === 'string' && paramsRec['projectPath'].trim()
          ? paramsRec['projectPath'].trim()
          : undefined;
        const rawWfProjectName = typeof paramsRec['projectName'] === 'string' && paramsRec['projectName'].trim()
          ? paramsRec['projectName'].trim()
          : undefined;
        const resolvedWfProject = resolveWorkerProjectForClusterJob(
          daemon,
          { projectId: rawWfProjectId, projectPath: rawWfProjectPath, projectName: rawWfProjectName },
          `execute remote workflow step "${frame.jobId}"`,
        );
        const rawTimeoutMs =
          typeof paramsRec['timeoutMs'] === 'number' && Number.isInteger(paramsRec['timeoutMs']) && paramsRec['timeoutMs'] > 0
            ? paramsRec['timeoutMs']
            : undefined;
        const invoked = await stepSessionStorage.run(watchQuestions, () => daemon.registry.invoke('workflows.executeStep', {
          runId: typeof paramsRec['runId'] === 'string' ? paramsRec['runId'] : frame.sessionId,
          projectId: resolvedWfProject.id,
          stepId: typeof paramsRec['stepId'] === 'string' ? paramsRec['stepId'] : frame.jobId,
          ...(typeof paramsRec['stepName'] === 'string' ? { stepName: paramsRec['stepName'] } : {}),
          ...(paramsRec['kind'] === 'prompt' || paramsRec['kind'] === 'tool' ? { kind: paramsRec['kind'] } : {}),
          prompt: typeof paramsRec['prompt'] === 'string' ? paramsRec['prompt'] : '',
          ...(typeof paramsRec['toolName'] === 'string' ? { toolName: paramsRec['toolName'] } : {}),
          ...(paramsRec['toolInput'] && typeof paramsRec['toolInput'] === 'object' && !Array.isArray(paramsRec['toolInput'])
            ? { toolInput: paramsRec['toolInput'] as Record<string, unknown> }
            : {}),
          ...(paramsRec['priorOutputs'] && typeof paramsRec['priorOutputs'] === 'object' && !Array.isArray(paramsRec['priorOutputs'])
            ? { priorOutputs: paramsRec['priorOutputs'] as Record<string, string> }
            : {}),
          ...(rawTimeoutMs !== undefined ? { timeoutMs: rawTimeoutMs } : {}),
          fencingEpoch: frame.fencingEpoch,
        }));
        if (!invoked.ok) {
          finishWorkerJob(false, undefined, invoked.message || 'Remote workflow step execution failed');
          return;
        }
        finishWorkerJob(true, invoked.result);
        return;
      }

      finishWorkerJob(false, undefined, `Unsupported cluster job method: "${frame.method}"`);
    } catch (err) {
      finishWorkerJob(false, undefined, err instanceof Error ? err.message : String(err));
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
    detachFns.push(svc.group.onPeerDisconnected((peerId) => {
      handleWorkerDisconnect(peerId);
    }));
    const staleWorkerSweepTimer = setInterval(() => {
      if (daemon.live.daemonStopped || daemon.sink.isClosed() || clusterService !== svc) return;
      reconcileStaleWorkers();
    }, 10_000);
    unrefTimer(staleWorkerSweepTimer);
    detachFns.push(() => {
      clearInterval(staleWorkerSweepTimer);
    });
    detachFns.push(svc.group.onEnvelope((env) => {
      if (env.senderId) {
        try {
          svc.coordinator.heartbeat(env.senderId);
        } catch {
          // ignore if sender is not registered as a worker node
        }
      }
      if (env.kind === 'job.claim') {
        if (
          isValidJobClaimFrame(env.payload)
          && env.payload.ownerNodeId === env.senderId
          && env.payload.workerNodeId === svc.group.nodeId
        ) {
          void handleInboundJobClaim(svc, env.payload);
        }
        return;
      }
      if (env.kind === 'mesh.frame.chunk') {
        const assembled = ingestJobClaimChunk(env.senderId, env.payload);
        if (
          assembled
          && assembled.ownerNodeId === env.senderId
          && assembled.workerNodeId === svc.group.nodeId
        ) {
          void handleInboundJobClaim(svc, assembled);
        }
      }
    }));
    detachFns.push(jobLeaseManager.onControl(handleInboundWorkerJobControl));
    detachFns.push(jobLeaseManager.onHeartbeat(applyJobHeartbeat));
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
    detachFns.push(jobLeaseManager.onDelta((frame) => {
      try {
        svc.coordinator.heartbeat(frame.workerNodeId);
      } catch {
        // ignore
      }
      applyJobDeltaToLocalSession(frame);
    }));
    detachFns.push(jobLeaseManager.onResult((frame) => {
      try {
        svc.coordinator.heartbeat(frame.workerNodeId);
      } catch {
        // ignore
      }
      applyJobResultToLocalSession(frame);
    }));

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

    if (!clusterService || !jobLeaseManager) {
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
    const clusterRt = daemon.live.optInRuntimes.cluster;
    if (!clusterRt) return null;

    const safeTitle = redactLocalText(req.title, daemon.secretValuesProvider());
    const safePrompt = redactLocalText(req.prompt, daemon.secretValuesProvider());
    const child = daemon.engine.createSession({
      projectId: project.id,
      ...(req.parentSessionId ? { parentSessionId: req.parentSessionId, agent: true } : {}),
      title: safeTitle,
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
        projectId: project.id,
        projectName: project.name,
        projectPath: project.path,
        title: safeTitle,
        prompt: safePrompt,
        driverId: effectiveDriver,
        ...(req.model ? { model: req.model } : {}),
        permissionCeiling: effectiveMode,
        autonomyCeiling: effectiveAutonomy,
      },
      permissionCeiling: effectiveMode,
      issuedAt: daemon.clockNow(),
    };
    const inGroup = clusterService.group.getStatus().inGroup;
    if (!inGroup || !clusterService.isPeerReachableOnMesh(targetNode.id)) {
      handleWorkerDisconnect(targetNode.id);
      throw new Error(
        `Cannot dispatch delegated job "${jobId}" to cluster worker "${targetNode.id}": mesh group or peer connection unavailable`,
      );
    }
    try {
      clusterRt.sendMeshExecutionFrame(clusterService.group, claimFrame, targetNode.id);
    } catch (err) {
      handleWorkerDisconnect(targetNode.id);
      throw err;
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
    executeRemoteStep: async ({ runId, step, nodeId, fencingToken, priorOutputs, signal, context }) => {
      const daemon = getDaemon();
      const makeDisconnectError = (nId: string, token: number, msg: string): Error => {
        const Ctor = daemon.live.optInRuntimes.workflows?.RemoteWorkerDisconnectedError;
        return Ctor ? new Ctor(nId, token, msg) : new Error(msg);
      };
      const clusterRt = daemon.live.optInRuntimes.cluster;
      if (!clusterService || !jobLeaseManager || !clusterRt) {
        throw makeDisconnectError(nodeId, fencingToken, 'mod-cluster is unavailable');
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
      const wfStepProjectAndTimeoutParams = {
        ...(wfProject?.id ?? context?.projectId ? { projectId: wfProject?.id ?? context?.projectId } : {}),
        ...(wfProject?.name ? { projectName: wfProject.name } : {}),
        ...(wfProject?.path ? { projectPath: wfProject.path } : {}),
        ...(step.timeoutMs !== undefined ? { timeoutMs: step.timeoutMs } : {}),
      };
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
                ...(step.kind && step.kind !== 'approval' ? { kind: step.kind } : {}),
                prompt: step.prompt,
                ...(step.toolName ? { toolName: step.toolName } : {}),
                ...(step.toolInput ? { toolInput: step.toolInput } : {}),
                ...wfStepProjectAndTimeoutParams,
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
        const unsubHeartbeat = jobLeaseManager!.onHeartbeat((beat) => {
          if (beat.jobId === jobId) context?.onWaiting?.(beat.waitingForUser ? waitNotice(nodeId) : undefined);
        });
        const cleanup = (): void => {
          unsubResult();
          unsubHeartbeat();
          context?.onWaiting?.(undefined);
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
            params: {
              runId,
              stepId: step.id,
              stepName: step.name,
              ...(step.kind && step.kind !== 'approval' ? { kind: step.kind } : {}),
              prompt: step.prompt,
              ...(step.toolName ? { toolName: step.toolName } : {}),
              ...(step.toolInput ? { toolInput: step.toolInput } : {}),
              ...wfStepProjectAndTimeoutParams,
              priorOutputs,
            },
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
    reconcileStaleWorkers,
    handleRemoteFleetControl,
    trySpawnRemoteDelegatedSession,
    createWorkflowRemoteStepExecutor,
    publishMemoryDelta,
    dispose,
  };
}
