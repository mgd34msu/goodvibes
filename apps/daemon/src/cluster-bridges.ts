import { createHash, randomUUID } from 'node:crypto';
import { StoppedWaitingError } from '@goodvibes/client-runtime/remote-service-call';
import {
  DriverIdSchema,
  permissionModeToAutonomyLevel,
  RefusedError,
  type DriverId,
  type PermissionMode,
  type ProjectRecord,
  type SessionRecord,
} from '@goodvibes/contracts';
import { orAborted } from '@goodvibes/driver-core';
import type {
  FleetControlVerb,
  FleetProcessNode,
  FleetRemoteControlPayload,
} from '@goodvibes/fleet';
import { setForwardBy } from '@goodvibes/kernel';
import type { CiBranch, CiFailure } from '@goodvibes/mod-ci-watch';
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
  SessionReplicaSnapshot,
  SessionReplicationManager,
  StepNeeds,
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
import { buildDefaultExportRedactionContext } from './auth-principals.ts';
import {
  CHAT_CALL, ChatsElsewhere, FILE_CALL, isSameProgram, programOf, toAgent, type MoreWork, type WorkElsewhere, type WorksWith,
} from './remote-agent-chats.ts';
import { OUTPUTS_CALL, replyOf, type KeptOutput } from './cluster-agent-replies.ts';
import { CiFailures, type CiRepair } from './cluster-ci-failures.ts';
import { GO_ON, type GoOn } from './cluster-job-continuation.ts';
import { SharedMessages, type ChatSharer } from './cluster-messages.ts';
import {
  isOverToken,
  jobOfStep,
  JobsElsewhere,
  MORE_WORK,
  RESULT_TO_COME,
  stepJobId,
  tellMayStillFinish,
  wentWith,
  type AgentElsewhere,
  type ClusterLink,
} from './cluster-outgoing-jobs.ts';
import { JobsHere } from './cluster-incoming-jobs.ts';
import { FoundProjectSchema, ProjectSearch } from './cluster-project-search.ts';
import { startedFrom, stepReadTexts, stepStartedFrom, type StartedFrom } from './cluster-job-origin.ts';
import { callNameOf, isThere, postToWorker, stopThere } from './cluster-worker-http.ts';
import { chosenFor } from './handoff-security.ts';
import { machineIdOf, machineName } from './mesh-request-client.ts';
import type { CutOffWork, JobSessions } from './interrupted-work-resume.ts';
import type { DaemonContext, SpawnDelegatedSessionResult } from './daemon-context.ts';
import type { ClusterRuntimePort } from './opt-in-ports.ts';
import type { DelegateRequest } from './turn-pipeline.ts';
import { readableOutputs } from './workflow-sources.ts';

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
  /** Another agent tells one at work there something. Gives the name of its machine when that can't be reached: then it is read after what it is at. */
  readonly tellElsewhere: (sessionId: string, text: string, id: string) => Promise<{ readonly waitsFor?: string }>;
  /** The chats whose agent goes on there with the next message. */
  readonly chats: ChatsElsewhere;
  /** What an agent here is given of one it waited for, with what is still to come when that one's machine was lost. */
  readonly answerFor: (parentSessionId: string, sessionId: string, content: string) => string;
  /** Stops the agent of a session on the machine it works on; false when it works on none. */
  readonly stopElsewhere: (sessionId: string) => boolean;
  /** The turn that an agent on another machine replies in, in a session of this one. */
  readonly turnElsewhere: (sessionId: string) => string | undefined;
  /** What calls of a turn gave back. Those of an agent on another machine are fetched from there; the error says when that can't be. */
  readonly toolOutputs: (sessionId: string, turnId: string, callIds: readonly string[]) => Promise<readonly KeptOutput[]>;
  /** Whether a session here works (`open`) or has worked on a job of another machine. */
  readonly jobStateOf: JobSessions['stateOf'];
  /** Goes on with the jobs of other machines that a restart cut off. */
  readonly goOnWithJobs: () => void;
  /** Null when the agent was not meant for another machine; `whyHere` says why one that was is to run here. */
  readonly trySpawnRemoteDelegatedSession: (req: DelegateRequest) => Promise<SpawnDelegatedSessionResult | { readonly whyHere: string } | null>;
  /**
   * Hands a run of a schedule or the repair of a CI failure to the machine that leads the group. Null when that one
   * can't be reached or does not have the project: nothing has begun there then, so the run belongs here. Rejects when
   * this machine refuses the run, by a hook for example.
   */
  readonly startOnLeader: (run: {
    readonly project: ProjectRecord;
    readonly title: string;
    readonly prompt: string;
    readonly signal: AbortSignal | undefined;
    readonly ci?: CiRepair | undefined;
  }) => Promise<RunOnLeader | null>;
  /**
   * Whether a CI failure falls to this machine: false when another one that watches the branch has taken it.
   * `lookUp` gets the runs that failed from the forge, for when a webhook did not name them.
   */
  readonly takeCiFailure: (failure: CiFailure, mayRepair: boolean, lookUp: () => Promise<CiFailure>) => Promise<boolean>;
  /** Tells the other machines that watch the branch that its repair was stopped here, so it is no attempt. */
  readonly tellCiRepairStopped: (branch: CiBranch) => void;
  /** The branch that a session here repairs for another machine, which goes on watching it. */
  readonly branchWatchedElsewhere: (sessionId: string) => CiBranch | undefined;
  /** Settles which machine answers a chat or a mail account that several have set up. */
  readonly messages: SharedMessages;
  readonly createWorkflowRemoteStepExecutor: () => WorkflowRemoteStepExecutor<WorkflowStepDef, WorkflowStepRunContext>;
  readonly publishMemoryDelta: () => {
    readonly sent: boolean;
    readonly exportedEntries: number;
    readonly exportedTombstones: number;
  };
  readonly dispose: () => void;
}

/** What there is while the link to the other machines is on. */
interface LinkOn {
  readonly svc: ClusterService;
  readonly leases: ClusterJobLeaseManager;
  readonly elsewhere: JobsElsewhere;
}

/** The agent of a chat here that is to work on another machine. */
interface AgentToGive {
  readonly jobId: string;
  readonly session: SessionRecord;
  /** Undefined for a copy of an agent's chat, which is a chat of the user like any other. */
  readonly depth: number | undefined;
  readonly parentNodeId: string | undefined;
  readonly method: string;
  readonly about: Omit<WorkElsewhere, 'jobId' | 'sessionId' | 'name'>;
  readonly params: Readonly<Record<string, unknown>>;
  readonly turnId?: string;
  readonly onEnd?: AgentElsewhere['onEnd'];
}

interface PendingJobClaimChunkTransfer {
  readonly transferId: string;
  readonly senderId: string;
  readonly totalChunks: number;
  readonly sha256: string;
  /** When the last piece of it arrived. */
  heardAt: number;
  readonly chunks: Map<number, Buffer>;
  bytesReceived: number;
}

const MAX_CLAIM_CHUNK_BYTES = 12 * 1024;
/** Of one that comes as a whole, as from a machine with 4.4.0. */
const MAX_CLAIM_REASSEMBLED_BYTES = 4 * 1024 * 1024;
/** Longer than a link may be silent before it is closed, and with it what was on its way. */
const CLAIM_CHUNK_TTL_MS = 60_000;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
/** A machine that is heard of all the time is told what it has missed only so often. */
const TELL_AGAIN_MS = 3_000;
const LEASE_RENEWAL_MS = 10_000;

const LINK_IS_OFF = 'The link to the other machines is turned off';
const NOT_IN_A_GROUP = 'This machine is not in a group with others';
const NONE_FITS = 'No free machine has what it needs';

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
  | 'markAnsweredByUser'
  | 'isAnsweredByUser'
  | 'isUnattended'
  | 'runPreSessionHooks'
  | 'delegationDepth'
  | 'whenToolsReady'
  | 'sessionWaits'
> & {
  readonly agentModels: Pick<DaemonContext['agentModels'], 'forAgent'>;
  readonly tools: Pick<DaemonContext['tools'], 'answerForModel'>;
  readonly live: Pick<DaemonContext['live'], 'daemonStopped' | 'optInRuntimes' | 'ownerProfileStore' | 'ciWatchService'> & Partial<Pick<DaemonContext['live'], 'activePaymentsHandle' | 'assistant' | 'assistantHandoff' | 'assistantWork'>>;
  readonly dataDir: string;
  readonly programActivities: Pick<DaemonContext['programActivities'], 'showElsewhere'>;
  readonly pausedFleetSessions: ReadonlySet<string>;
  readonly cutOffWork: Pick<CutOffWork, 'hasStarted' | 'goOnWithJob' | 'settle'>;
  readonly sharedChats?: ChatSharer | undefined;
  readonly connectMachines?: DaemonContext['connectMachines'] | undefined;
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

/** Whether it is on and takes new work. */
export function isClusterNodeAwake(node: ClusterNodeRecord): boolean {
  return node.online && !node.draining && node.powerState === 'awake';
}

export function createDaemonClusterBridges(getDaemon: () => ClusterBridgeDaemonPort): DaemonClusterBridges {
  let clusterService: ClusterService | null = null;
  let memoryHandle: MemoryModuleHandle | null = null;
  let workflowsEngine: WorkflowEngine | null = null;
  let isWorkflowsEnding = false;
  let powerManager: PowerManager | null = null;

  let jobLeaseManager: ClusterJobLeaseManager | null = null;
  /** Work that goes on while the link is off is followed further when it is on again. */
  let jobs: { readonly here: JobsHere; readonly elsewhere: JobsElsewhere } | null = null;
  /** Null while the link is off. */
  let jobsElsewhere: JobsElsewhere | null = null;
  let projectSearch: ProjectSearch | null = null;
  let ciFailures: CiFailures | null = null;
  const messages = new SharedMessages(getDaemon);
  const chats = new ChatsElsewhere(getDaemon);
  let memoryBridge: MemoryReplicationBridge | null = null;
  let sessionReplication: SessionReplicationManager | null = null;

  const detachFns: Array<() => void> = [];
  const pendingClaimChunks = new Map<string, PendingJobClaimChunkTransfer>();

  const clearDetachFns = (): void => {
    if (jobsElsewhere) {
      jobs?.here.disconnect();
      jobsElsewhere.disconnect();
      chats.disconnect();
    }
    jobsElsewhere = null;
    projectSearch?.dispose();
    projectSearch = null;
    ciFailures?.dispose();
    ciFailures = null;
    messages.disconnect();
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
    const service = clusterService;
    memoryBridge = new clusterRt.MemoryReplicationBridge({
      store: storePort,
      localNodeId,
      allowedScopes: ['global', 'project'],
      nowFn: daemon.clockNow,
      elapsedFn: () => service.group.clock.elapsed(),
      send: (frame, targetPeer) => {
        for (const peerId of targetPeer === '*' ? service.getMeshStatus().connectedPeers : [targetPeer]) {
          try {
            jobLeaseManager?.sendBeside(service.group, frame, peerId);
          } catch {
            // It runs an earlier version, which takes none that is that long. The other machines get it.
          }
        }
      },
    });
    const unsubMem = memoryBridge.attachToGroup(service.group);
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
      if (now - tx.heardAt > CLAIM_CHUNK_TTL_MS) pendingClaimChunks.delete(k);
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
        heardAt: now,
        chunks: new Map<number, Buffer>(),
        bytesReceived: 0,
      };
      pendingClaimChunks.set(key, tx);
    } else if (tx.totalChunks !== totalChunks || tx.sha256 !== sha256) {
      pendingClaimChunks.delete(key);
      return null;
    }
    tx.heardAt = now;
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
    const leases = new clusterRt.ClusterJobLeaseManager(daemon.sink.db, {
      nowFn: daemon.clockNow,
      elapsedFn: () => svc.group.clock.elapsed(),
      writeLarge: (write) => daemon.sink.writeLarge(write),
    });
    leases.labelOf = (nodeId) => machineName(svc, nodeId);
    const nodeNow = (nodeId: string) => () => svc.coordinator.listNodes().find((n) => n.id === nodeId);
    const link: ClusterLink = {
      svc,
      leases,
      stopOverToken: async (lease) => {
        const find = nodeNow(lease.workerNodeId);
        const token = find() ? workerTokenOf(clusterRt, lease.workerNodeId) : null;
        // Without the two there is no way to it left.
        return token === null || !wentWith(lease, token) || stopThere(find, token, callNameOf(lease));
      },
    };
    jobs ??= {
      here: new JobsHere(daemon, clusterRt, link),
      elsewhere: new JobsElsewhere(daemon, () => workflowsEngine, chats, link),
    };
    const { here, elsewhere } = jobs;
    here.connect(link);
    elsewhere.connect(link);
    const projects = new ProjectSearch(daemon, svc, (nodeId, project, signal) => {
      const find = nodeNow(nodeId);
      const node = find();
      const token = node ? workerTokenOf(clusterRt, nodeId) : null;
      if (!node || !token) return undefined;
      const { label } = node;
      const noAnswer = (): Error => new Error(`${label} did not answer`);
      return postToWorker({
        find, label, token, method: 'project.findSame', params: { project }, signal, silenceMs: 0, unreached: noAnswer, lost: noAnswer,
      }).then((result) => FoundProjectSchema.parse(result).projectId);
    });
    jobLeaseManager = leases;
    jobsElsewhere = elsewhere;
    projectSearch = projects;
    const failures = new CiFailures(daemon.live, svc, (branch) =>
      here.isRepairing(branch) || daemon.live.ciWatchService?.isRepairing(branch) === true);
    ciFailures = failures;
    messages.connect(svc);
    sessionReplication = new clusterRt.SessionReplicationManager({
      localNodeId: svc.group.nodeId,
      localManagedPolicy: toClusterManagedPolicy(daemon),
      nowFn: daemon.clockNow,
      elapsedFn: () => svc.group.clock.elapsed(),
    });
    detachFns.push(svc.group.time.onChange((change) => elsewhere.clockSetForward(setForwardBy(change))));

    // Before anything a machine says is held against the time this one has been away.
    detachFns.push(svc.group.onEnvelope((env) => {
      elsewhere.noticeOwnAbsence();
      elsewhere.noticeClock(env.senderId, svc.group.isInGroupTime(env.senderId) ? undefined : env.sentAt);
      if (env.kind === 'job.control') here.answerStop(env.senderId, env.payload);
      if (env.kind === 'job.heartbeat' && env.payload && typeof env.payload === 'object') {
        elsewhere.heardOf((env.payload as Record<string, unknown>)['jobId']);
      }
    }));
    detachFns.push(leases.attachToGroup(svc.group));
    detachFns.push(leases.onControl((frame) => here.control(frame)));
    const takeClaim = (senderId: string, claim: unknown): void => {
      if (isValidJobClaimFrame(claim) && claim.ownerNodeId === senderId) void here.begin(claim);
    };
    const toldAt = new Map<string, number>();
    detachFns.push(svc.group.onPeerDisconnected((peerId) => {
      toldAt.delete(peerId);
      here.lost(peerId);
      projects.lost(peerId);
      failures.lost(peerId);
      messages.lost(peerId);
      elsewhere.show();
    }));
    detachFns.push(svc.group.onEnvelope((env) => {
      projects.receive(env);
      failures.receive(env);
      messages.receive(env);
      if (env.senderId) {
        try {
          svc.coordinator.heartbeat(env.senderId);
        } catch {
          // ignore if sender is not registered as a worker node
        }
        // What it missed goes there when it has said in which way it takes it, which is the first it does.
        if (leases.takesParts(env.senderId) !== undefined && Date.now() - (toldAt.get(env.senderId) ?? 0) > TELL_AGAIN_MS) {
          toldAt.set(env.senderId, Date.now());
          here.reached(env.senderId);
          elsewhere.reached(env.senderId);
        }
      }
      takeClaim(env.senderId, env.kind === 'job.claim' ? env.payload
        : env.kind === 'mesh.frame.chunk' ? ingestJobClaimChunk(env.senderId, env.payload) : undefined);
    }));
    const takeReadTexts = (snap: SessionReplicaSnapshot): void => {
      here.takeReadTexts(snap.ownerNodeId, snap.sessionId, snap.taintLedger);
      sessionReplication?.forget(snap.sessionId);
    };
    detachFns.push(sessionReplication.attachToGroup(svc.group, takeReadTexts));
    leases.onLongFrame = (senderId, frame) => {
      if (frame.kind === 'memory.delta') {
        memoryBridge?.receive(senderId, frame);
        return;
      }
      if (frame.kind !== 'session.delta') {
        takeClaim(senderId, frame);
        return;
      }
      const { accepted, snapshot } = sessionReplication?.ingestSessionDelta(senderId, frame) ?? {};
      if (accepted && snapshot) takeReadTexts(snapshot);
    };
    leases.onCopy = (senderId, frame) => svc.copies.receive(senderId, frame);
    leases.onCall = (senderId, frame) => svc.calls.receive(senderId, frame);
    detachFns.push(
      svc.calls.handle(OUTPUTS_CALL, async (raw) => here.outputsOf(raw)),
      svc.calls.handle(CHAT_CALL, async (raw, nodeId) => chats.chatFor(raw, nodeId)),
      svc.calls.handle(FILE_CALL, (raw, nodeId) => chats.fileFor(raw, nodeId)),
    );
    svc.calls.connect((frame, nodeId, lane) => leases.sendWhileLinked(svc.group, frame, nodeId, lane));
    svc.copies.connect({
      linked: () => svc.connectedPeerIds(),
      send: (frame, nodeId) => leases.sendWhileLinked(svc.group, frame, nodeId),
    });
    svc.nodesForStep = (step) => nodesForStep(svc, clusterRt, step);
    daemon.connectMachines?.(svc);
    detachFns.push(() => {
      svc.nodesForStep = undefined;
      daemon.connectMachines?.(null);
      svc.copies.disconnect();
      svc.calls.disconnect();
    });

    elsewhere.restore();
    chats.connect({ svc, begin: goOnThere });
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
      throw new Error('The link to the other machines is off. Turn it on first: this agent works on another machine.');
    }
    await jobsElsewhere.control(node, verb, payload?.text);
    return true;
  };

  const linkOn = (): LinkOn | undefined =>
    (clusterService && jobLeaseManager && jobsElsewhere ? { svc: clusterService, leases: jobLeaseManager, elsewhere: jobsElsewhere } : undefined);

  /** Why that machine can't be given anything now, in the words of the lists of machines; undefined when it can. */
  const whyNotFree = (svc: ClusterService, nodeId: string, canReach: (nodeId: string) => boolean): string | undefined => {
    const node = svc.coordinator.listNodes().find(({ id }) => id === nodeId);
    if (!node) return `There is no machine "${nodeId}" in the group`;
    if (!canReach(nodeId)) return `${node.label} is not connected`;
    if (!node.online || node.powerState === 'sleeping') return `${node.label} is off or asleep`;
    return isClusterNodeAwake(node) ? undefined : `${node.label} takes no new work`;
  };

  /** Waits for a machine whose link was just lost, as long as it may be back. */
  const untilLinked = async (svc: ClusterService, nodeId: string, canReach: (nodeId: string) => boolean, signal?: AbortSignal): Promise<void> => {
    if (!canReach(nodeId) && svc.group.listMembers().some((m) => m.nodeId === nodeId && !m.revoked)) await orAborted(svc.lookForPeer(nodeId), signal);
  };

  /** Asks machines that have not been heard of for a while whether they are there. Those with an access token say nothing by themselves. */
  const lookForSilent = async (
    svc: ClusterService, isMeant: (nodeId: string) => boolean, signal?: AbortSignal, staleAfterMs?: number,
  ): Promise<void> => {
    const silent = svc.coordinator.listNodes(staleAfterMs).filter(({ id, online, draining, endpoint }) => !online && !draining && endpoint && isMeant(id));
    await Promise.all(silent.map(async ({ id }) => {
      const find = (): ClusterNodeRecord | undefined => svc.coordinator.listNodes().find((node) => node.id === id);
      if (await isThere(find, signal)) svc.coordinator.heartbeat(id);
    }));
  };

  /** The machines that can take a job now, the one to take first at the front. */
  const nodesForJob = (
    svc: ClusterService,
    canReach: (nodeId: string) => boolean,
    requiredCapabilities?: readonly string[],
    excludeNodeIds: readonly string[] = [],
    staleAfterMs?: number,
  ): readonly string[] => {
    const usable = new Set(svc.coordinator.listNodes(staleAfterMs).filter((n) => isClusterNodeAwake(n) && canReach(n.id)).map((n) => n.id));
    const found: string[] = [];
    for (;;) {
      const next = svc.coordinator.routeJob({
        requiredCapabilities,
        staleAfterMs,
        excludeNodeIds: [...excludeNodeIds, ...found],
        isNodeAwake: (nodeId) => usable.has(nodeId),
      });
      if (!next) return found;
      found.push(next.id);
    }
  };

  /** A workflow step also runs on a computer that isn't in the group, with its access token. */
  const isByHand = (clusterRt: ClusterRuntimePort, nodeId: string): boolean => workerTokenOf(clusterRt, nodeId) !== null;
  const reachesForStep = (svc: ClusterService, clusterRt: ClusterRuntimePort) => (nodeId: string): boolean =>
    svc.isPeerReachableOnMesh(nodeId) || isByHand(clusterRt, nodeId);

  /** The machines that can take a workflow step now. Before there is none, those that have been silent are asked. */
  const nodesForStep = async (svc: ClusterService, clusterRt: ClusterRuntimePort, step: StepNeeds): Promise<readonly string[]> => {
    const { requiredCapabilities, excludeNodeIds, staleAfterMs, signal } = step;
    const free = (): readonly string[] =>
      nodesForJob(svc, reachesForStep(svc, clusterRt), requiredCapabilities, excludeNodeIds, staleAfterMs);
    const now = free();
    if (now.length > 0) return now;
    await lookForSilent(svc, (nodeId) => isByHand(clusterRt, nodeId), signal, staleAfterMs);
    return free();
  };

  /**
   * The first of these machines that has the project, with the project's id there, or why the job is done here when that
   * may be. A machine that was named has the project, or nothing is done at all.
   */
  const nodeWithProject = async (job: {
    readonly project: ProjectRecord;
    readonly nodeIds: readonly string[];
    readonly isNamed: boolean;
    readonly mayRunHere: boolean;
    readonly canReach: (nodeId: string) => boolean;
    readonly signal?: AbortSignal | undefined;
    readonly onWaiting?: ((waitsOn: string | undefined) => void) | undefined;
  }): Promise<{ readonly nodeId: string; readonly projectId: string } | { readonly whyNone: string }> => {
    const { project, nodeIds, signal } = job;
    const svc = clusterService;
    const search = projectSearch;
    const elsewhere = jobsElsewhere;
    if (!svc || !search || !elsewhere) return { whyNone: LINK_IS_OFF };
    if (nodeIds.length === 0) return { whyNone: NONE_FITS };
    const withProject = async (ids: readonly string[], onlyFirst: boolean) => {
      const { answers, ...about } = await search.ask(ids, project, signal);
      const found: { readonly nodeId: string; readonly projectId: string }[] = [];
      const silent: string[] = [];
      /** Why machines that answered can't tell. */
      const failed: string[] = [];
      for (const [i, nodeId] of ids.entries()) {
        const answer = await answers[i]!;
        if (answer === 'missing') continue;
        if ('projectId' in answer) found.push({ nodeId, projectId: answer.projectId });
        else if (answer.isFinal) failed.push(answer.problem);
        else silent.push(nodeId);
        if (onlyFirst && found.length > 0) break;
      }
      return { ...about, found, silent, failed };
    };
    const { found, silent, failed, isRecognizable, onlyIn, unusable } = await withProject(nodeIds, true);
    if (found[0]) return found[0];
    if (signal?.aborted) throw new Error('Cancelled');
    if (unusable) {
      const whyNone = unusable.replace(/\.$/, '');
      if (job.mayRunHere) return { whyNone };
      throw new Error(`Nothing was started: ${whyNone}.`);
    }
    const labels = (ids: readonly string[]): string => ids.map((id) => elsewhere.labelOf(id)).join(', ');
    const why = failed.length > 0 ? ` (${failed.join(' ').replace(/\.$/, '')})` : '';
    // A named machine that says nothing can't be used now, like one that is off.
    if (job.mayRunHere && silent.length + failed.length === nodeIds.length) {
      return { whyNone: `${labels(nodeIds)} did not say whether it has the project "${project.name}"${why}` };
    }
    if (job.mayRunHere && !job.isNamed) {
      return { whyNone: `No other machine that ${silent.length + failed.length > 0 ? 'answered' : 'can take this'} has the project "${project.name}"${why}` };
    }
    const what = `the project "${project.name}" (here in ${project.path})`;
    if (!isRecognizable) {
      throw new Error(`Nothing was started: the Git repository of "${project.name}" has no commit and no remote, so GoodVibes can't tell which project on another machine is the same.`);
    }
    let problems: readonly string[] = failed;
    if (silent.length > 0) {
      job.onWaiting?.(`Waiting until ${labels(silent)} ${silent.length === 1 ? 'says whether it has' : 'say whether they have'} the project "${project.name}".`);
      const later = await search.waitForOneWith(silent, project, signal).finally(() => job.onWaiting?.(undefined));
      if (later.found) return later.found;
      if (signal?.aborted) throw new Error('Cancelled');
      problems = [...failed, ...later.problems.values()];
    }
    const where = onlyIn ? ` Without Git it is the same project only in ${onlyIn}, and without Git there too.` : '';
    if (!job.isNamed) {
      throw new Error(`Nothing was started: no machine that can take this says it has ${what}. Open it on one of them first: ${labels(nodeIds)}.${where}${problems.map((problem) => ` ${problem}`).join('')}`);
    }
    if (problems[0]) {
      throw new Error(`Nothing was started: ${labels(nodeIds)} did not say whether it has ${what}. ${problems[0]}`);
    }
    const others = (await withProject(nodesForJob(svc, job.canReach, undefined, nodeIds), false)).found.map(({ nodeId }) => nodeId);
    const who = others.length === 0 ? 'No other machine that can be reached has it.' : `${labels(others)} ${others.length === 1 ? 'has' : 'have'} it.`;
    throw new Error(`Nothing was started: ${labels(nodeIds)} does not have ${what}. Open it there first.${where} ${who}`);
  };

  const trySpawnRemoteDelegatedSession: DaemonClusterBridges['trySpawnRemoteDelegatedSession'] = async (req) => {
    const targetNodeId = req.targetNodeId?.trim();
    const placement = req.placement;
    if (!targetNodeId && !placement) {
      return null;
    }
    // A machine that is named without more is meant, and no other one.
    const mayRunHere = placement?.fallbackLocal ?? !targetNodeId;
    const runHere = (why: string, more = ''): { readonly whyHere: string } => {
      if (mayRunHere) return { whyHere: `${why}, so it runs here.` };
      throw new Error(`${why}.${more}`);
    };
    const daemon = getDaemon();
    if (!clusterService || !jobLeaseManager || !jobsElsewhere) return runHere(LINK_IS_OFF);
    const svc = clusterService;
    if (!svc.group.getStatus().inGroup) return runHere(NOT_IN_A_GROUP);

    const canReach = (nodeId: string): boolean => svc.isPeerReachableOnMesh(nodeId);
    const namedId = machineIdOf(svc, targetNodeId || placement?.nodeId?.trim());
    if (namedId === svc.group.nodeId) return null;
    if (namedId) await untilLinked(svc, namedId, canReach, req.signal);
    const why = namedId && whyNotFree(svc, namedId, canReach);
    if (why) {
      const others = svc.coordinator.listNodes().filter(({ id }) => id !== svc.group.nodeId);
      return runHere(why, others.some(({ id }) => id === namedId) ? '' : ` The others are ${others.map(({ label }) => label).join(', ') || 'none'}.`);
    }
    const nodeIds = namedId ? [namedId] : nodesForJob(svc, canReach, placement?.requiredCapabilities);
    if (nodeIds.length === 0) return runHere(NONE_FITS);

    const parent = req.parentSessionId ? daemon.sink.getSession(req.parentSessionId) : undefined;
    const project = daemon.resolveTargetProject(req.projectId ?? parent?.projectId, 'spawn remote delegated subagent');
    const { projectIdThere } = req;
    const at = namedId && projectIdThere !== undefined ? { nodeId: namedId, projectId: projectIdThere }
      : await nodeWithProject({ project, nodeIds, isNamed: Boolean(namedId), mayRunHere, canReach, signal: req.signal });
    return 'whyNone' in at ? runHere(at.whyNone) : await placeAgent(at.nodeId, project, req, at.projectId) ?? runHere(LINK_IS_OFF);
  };

  /** Sends the texts an agent or a step goes on from after it, so that it begins without waiting for them. `id` names it there. */
  const sendReadTexts = (lease: JobLeaseRecord, id: string, mode: PermissionMode, taintLedger: ReturnType<typeof stepReadTexts>): void => {
    if (!sessionReplication || !clusterService || !jobLeaseManager || (taintLedger.sources.length === 0 && !taintLedger.incomplete)) return;
    const daemon = getDaemon();
    sessionReplication.upsertOwnedSession({
      sessionId: id,
      fencingEpoch: lease.fencingEpoch,
      workerMode: mode,
      jobCeiling: mode,
      originPolicy: toClusterManagedPolicy(daemon),
      taintLedger,
      lastEventSeq: daemon.sink.getCurrentSeq(),
    });
    try {
      const isAnyLength = jobLeaseManager.takesParts(lease.workerNodeId) === true;
      jobLeaseManager.sendAbout(clusterService.group, lease, sessionReplication.exportDeltaFrame(id, isAnyLength), lease.workerNodeId);
    } catch {
      // It has begun there already.
    }
    sessionReplication.forget(id);
  };

  /** Starts a session here whose agent works on another machine; `run` is what GoodVibes starts by itself there. */
  const placeAgent = async (
    nodeId: string,
    project: ProjectRecord,
    req: Parameters<DaemonClusterBridges['trySpawnRemoteDelegatedSession']>[0],
    projectIdThere: string,
    run?: { readonly onEnd: NonNullable<AgentElsewhere['onEnd']>; readonly ci?: CiRepair | undefined },
  ): Promise<SpawnDelegatedSessionResult | null> => {
    const daemon = getDaemon();
    // Compute worker ceiling intersection before dispatching remotely
    const parsedDriver = req.driverId ? DriverIdSchema.safeParse(req.driverId) : undefined;
    if (parsedDriver && !parsedDriver.success) {
      throw new Error(`Invalid driverId for remote delegate: "${req.driverId}"`);
    }
    // Without a name it gets the program and the model that new chats have on that machine, which says what these are.
    // A model named without a program is one of the program that new chats have here.
    const driverId = parsedDriver?.data ?? (req.model ? daemon.sink.getSetting<DriverId>('drivers.default', 'native') : undefined);
    const named = driverId ? { driverId } : {};
    if (driverId) daemon.assertDriverAllowedByManagedPolicy(driverId);
    // The hooks of that machine run there, before its session begins. One that is cut off here can take longer to end than GoodVibes.
    const tellWarnings = await orAborted(daemon.runPreSessionHooks({
      projectId: project.id,
      title: req.title,
      cwd: project.path,
      ...(run
        ? { source: run.ci ? 'ci-watch' : 'schedule' }
        : { ...named, ...(req.model ? { model: req.model } : {}), source: 'delegate' }),
    }, req.signal), req.signal);

    const link = linkOn();
    const clusterRt = daemon.live.optInRuntimes.cluster;
    if (!link || !clusterRt) return null;

    const child = daemon.engine.createSession({
      projectId: project.id,
      ...(req.parentSessionId ? { parentSessionId: req.parentSessionId, agent: true } : {}),
      title: req.title,
      ...named,
      ...(req.model ? { model: req.model } : {}),
      ...req.session,
    });
    const acpAgentId = req.session?.acpAgentId;
    if (acpAgentId) daemon.engine.setSessionOverrides(child.id, { ...daemon.engine.getSessionOverrides(child.id), acpAgentId });
    req.onSessionCreated?.(child.id);
    const now = daemon.clockNow();
    const messageId = randomUUID();
    daemon.sink.commit(daemon.sink.asNewestMessage({
      id: messageId,
      sessionId: child.id,
      role: 'user',
      content: req.prompt,
      driverId: child.driverId,
      deliveryState: 'sent',
      createdAt: now,
      updatedAt: now,
    }));
    tellWarnings(child.id, true);
    if (req.parentSessionId) {
      daemon.exposure.inherit(req.parentSessionId, child.id);
      daemon.policy.taintLedger.inherit(req.parentSessionId, child.id);
      if (daemon.isTriggerOrigin(req.parentSessionId)) {
        daemon.markTriggerOrigin(child.id, req.parentSessionId);
      }
    }
    if (run?.ci) {
      daemon.exposure.record(child.id, 'ci', run.ci.repo);
      daemon.policy.taintLedger.recordRead(child.id, 'ci', run.ci.repo, run.ci.summary);
    }
    daemon.narrowSessionCeiling(child.id, req.parentSessionId);
    // Only one that begins takes the place of an agent.
    const depth = (req.parentSessionId ? (daemon.delegationDepth.get(req.parentSessionId) ?? 0) : 0) + 1;
    const { agent, refusal } = giveAgent(link, {
      jobId: `cjob_${randomUUID().slice(0, 12)}`,
      session: child,
      depth,
      parentNodeId: req.parentSessionId ? `session:${req.parentSessionId}` : undefined,
      method: 'delegate.spawn',
      about: {
        nodeId,
        projectId: projectIdThere,
        projectHere: project.id,
        // One that is only there has its chat among those of the assistant.
        isProjectHere: !project.assistant || projectIdThere === project.id,
        messageIds: [messageId],
        with: worksWith(clusterRt, child),
        ...(driverId ? {} : { isOwnProgram: true }),
      },
      params: {
        ...named,
        ...(run ? { origin: 'schedule' } : { depth }),
        ...(run?.ci ? { ci: run.ci } : {}),
        prompt: req.prompt,
        ...(req.model ? { model: req.model } : {}),
        ...(req.session?.options ? { options: [...req.session.options] } : {}),
        ...(acpAgentId ? { acpAgentId } : {}),
      },
      ...(run ? { onEnd: run.onEnd } : {}),
    });
    if (refusal) throw refusal;
    return {
      sessionId: child.id,
      status: 'running',
      summary: req.title,
      hostNodeId: nodeId,
      hostName: machineName(link.svc, nodeId),
      remoteSessionId: agent.remoteSessionId,
      fencingToken: agent.fencingEpoch,
    };
  };

  /** What an agent has here, for the machine it works on: its level is the one it would have here, High and Medium apart. */
  const worksWith = (clusterRt: ClusterRuntimePort, session: SessionRecord): WorksWith => {
    const daemon = getDaemon();
    const { id } = session;
    const hostMode = daemon.policy.clampPermissionMode(daemon.sink.getSetting<PermissionMode>('permissions.mode', 'jev-decides'));
    const level = daemon.engine.getSessionOverrides(id);
    const { effectiveMode } = clusterRt.computeEffectiveSessionPermissionMode({
      workerMode: hostMode,
      jobCeiling: level?.permissionMode ?? hostMode,
      originPolicy: toClusterManagedPolicy(daemon),
      workerPolicy: toClusterManagedPolicy(daemon),
    });
    return {
      ...chosenFor(daemon, id),
      ...programOf(daemon, session),
      permissionMode: effectiveMode,
      autonomyLevel: daemon.policy.clampAutonomyLevel(
        level?.autonomyLevel
          ?? (level?.permissionMode ? permissionModeToAutonomyLevel(level.permissionMode) : daemon.sink.getAutonomyLevel()),
      ),
    };
  };

  /** Gives the agent of a chat here to another machine, and follows it from there. `refusal` is why that machine did not take it, which the chat says too. */
  const giveAgent = (
    { svc, leases, elsewhere }: LinkOn,
    { jobId, session, depth, parentNodeId, method, about, params, turnId, onEnd }: AgentToGive,
  ): { readonly agent: AgentElsewhere; readonly refusal?: Error } => {
    const daemon = getDaemon();
    const { nodeId } = about;
    const { permissionMode, autonomyLevel } = about.with;
    // One that goes on keeps its place in the list of agents.
    const node = daemon.fleet.getProcessNode(`sub_${session.id}`);
    const lease = leases.claimJob({ jobId, sessionId: session.id, ownerNodeId: svc.group.nodeId, workerNodeId: nodeId, minFencingEpoch: node?.fencingToken });
    // A session that has just been made doesn't say yet that it is an agent.
    const stored = daemon.sink.getSession(session.id);
    const agent: AgentElsewhere = {
      jobId,
      sessionId: session.id,
      remoteSessionId: node?.remoteSessionId ?? `rsess_${randomUUID().slice(0, 12)}`,
      nodeId,
      fencingEpoch: lease.fencingEpoch,
      text: '',
      replies: [],
      isWaiting: false,
      isPaused: false,
      askedAt: 0,
      ...(turnId !== undefined ? { turnId } : {}),
      ...(onEnd ? { onEnd } : {}),
    };
    try {
      chats.note({ jobId, sessionId: session.id, name: machineName(svc, nodeId), ...about });
      if (depth !== undefined) daemon.markDelegatedChild(session.id, depth);
      elsewhere.begin(agent, session.title, parentNodeId);
      leases.sendClaim(svc.group, {
        kind: 'job.claim',
        jobId,
        sessionId: session.id,
        ownerNodeId: lease.ownerNodeId,
        workerNodeId: nodeId,
        fencingEpoch: lease.fencingEpoch,
        leaseTtlMs: lease.leaseTtlMs,
        method,
        params: {
          remoteSessionId: agent.remoteSessionId,
          projectId: about.projectId,
          title: session.title,
          ...(daemon.live.assistantHandoff?.whoAsks(session.id) ? { isForAssistant: true } : {}),
          // And not only an agent of one of its agents.
          ...(stored && daemon.live.assistantWork?.isItsAgent(stored) ? { isStartedByAssistant: true } : {}),
          permissionCeiling: permissionMode,
          autonomyCeiling: autonomyLevel,
          startedFrom: startedFrom(daemon, session.id),
          takesPortions: true,
          ...params,
        },
        permissionCeiling: permissionMode,
        issuedAt: daemon.clockNow(),
      });
    } catch (err) {
      const refusal = err instanceof Error ? err : new Error(String(err));
      elsewhere.couldNotBegin(agent, refusal.message);
      return { agent, refusal };
    }
    sendReadTexts(lease, session.id, permissionMode, {
      sources: daemon.policy.taintLedger.getSources(session.id),
      incomplete: daemon.policy.taintLedger.isIncomplete(session.id),
    });
    return { agent };
  };

  const tellElsewhere: DaemonClusterBridges['tellElsewhere'] = async (sessionId, text, id) => {
    const link = linkOn();
    const lease = link?.elsewhere.leaseOf(sessionId);
    if (!link || !lease) throw new Error('This agent does not work on another machine any more.');
    const { elsewhere } = link;
    const { sink, policy: { taintLedger } } = getDaemon();
    const isTold = await elsewhere.tellFromAgent(sessionId, text, id);
    // What the one that writes has read counts as read there too.
    const mode = chats.work(lease.jobId)?.with.permissionMode;
    if (mode && sink.getSession(sessionId)) {
      sendReadTexts(lease, sessionId, mode, { sources: taintLedger.getSources(sessionId), incomplete: taintLedger.isIncomplete(sessionId) });
    }
    return isTold ? {} : { waitsFor: elsewhere.labelOf(lease.workerNodeId) };
  };

  /** Has an agent that has ended go on where it worked, with messages that are in its chat here already. */
  const goOnThere = ({ sessionId, messages, turnId, by, isByUser, from }: MoreWork): void => {
    const daemon = getDaemon();
    const link = linkOn();
    const clusterRt = daemon.live.optInRuntimes.cluster;
    const session = daemon.sink.getSession(sessionId);
    const newest = messages.at(-1);
    if (!session || !newest) return;
    if (!link || !clusterRt) throw new Error(`${LINK_IS_OFF}.`);
    const { work, places, since } = from;
    const now = worksWith(clusterRt, session);
    const { driverId, model, options, acpAgentId } = now;
    const isOtherProgram = !isSameProgram(now, work.with);
    // What that machine has by itself is a matter of its own rules
    if (isOtherProgram) daemon.assertDriverAllowedByManagedPolicy(driverId);
    const isOwnProgram = work.isOwnProgram === true && !isOtherProgram;
    const depth = daemon.delegationDepth.get(sessionId);
    daemon.fleet.clearSessionTerminated(sessionId);
    giveAgent(link, {
      jobId: `${MORE_WORK}${randomUUID().slice(0, 12)}`,
      session,
      depth,
      parentNodeId: session.agent && session.parentSessionId ? `session:${session.parentSessionId}` : undefined,
      method: GO_ON,
      about: {
        nodeId: work.nodeId,
        projectId: work.projectId,
        projectHere: work.projectHere,
        isProjectHere: work.isProjectHere,
        messageIds: [...since, ...messages].map(({ id }) => id),
        with: now,
        ...(isOwnProgram ? { isOwnProgram } : {}),
      },
      turnId,
      params: {
        ...(depth !== undefined ? { depth } : {}),
        ...(isOwnProgram ? {} : { driverId, ...(model ? { model } : {}), ...(options ? { options } : {}), ...(acpAgentId ? { acpAgentId } : {}) }),
        turnId,
        by,
        isByUser,
        places: [...places],
        since: since.map((message) => ({ ...toAgent(message), jobIds: [...chats.jobsWith(message)] })),
        messages: messages.map(toAgent),
        changed: {
          isProgram: isOtherProgram,
          isLevel: now.permissionMode !== work.with.permissionMode || now.autonomyLevel !== work.with.autonomyLevel,
          isChosen: now.reasoningEffort !== work.with.reasoningEffort || now.instructions !== work.with.instructions,
        },
      } satisfies GoOn,
    });
  };

  const startOnLeader: DaemonClusterBridges['startOnLeader'] = async ({ project, title, prompt, signal, ci }) => {
    const svc = clusterService;
    const elsewhere = jobsElsewhere;
    const nodeId = svc?.group.roles.holder('automation');
    if (!svc || !elsewhere || !projectSearch || !nodeId || nodeId === svc.group.nodeId || !svc.isPeerReachableOnMesh(nodeId)) return null;
    const node = svc.coordinator.listNodes().find((n) => n.id === nodeId);
    if (node && !isClusterNodeAwake(node)) return null;
    // One that has just gone to sleep does not answer, so nothing is handed to it.
    const projectIdThere = await projectSearch.find(nodeId, project, signal).catch(() => undefined);
    if (!projectIdThere || signal?.aborted || clusterService !== svc || !svc.isPeerReachableOnMesh(nodeId)) return null;
    const { promise: ended, resolve, reject } = Promise.withResolvers<void>();
    ended.catch(() => {});
    let sessionId: string | undefined;
    try {
      await placeAgent(nodeId, project, { title, prompt, signal, onSessionCreated: (id) => { sessionId = id; } }, projectIdThere, {
        ci,
        onEnd: (failure) => {
          if (failure === undefined) resolve();
          else reject(new Error(failure));
        },
      });
    } catch (err) {
      // Refused here, by a hook for example, it does not run on any machine.
      if (!sessionId) throw err;
      // It did not leave this machine, so it can run here.
      getDaemon().engine.deleteSession(sessionId);
      return null;
    }
    if (!sessionId) return null;
    const placedId = sessionId;
    return { sessionId: placedId, label: elsewhere.labelOf(nodeId), ended, stop: () => { elsewhere.stop(placedId); } };
  };

  const mayStopSteps = (): boolean => !getDaemon().live.daemonStopped && !isWorkflowsEnding;

  const workerTokenOf = (clusterRt: ClusterRuntimePort, nodeId: string): string | null => {
    try {
      return clusterRt.getWorkerAuthToken(
        {
          get: (k) => getDaemon().secrets.get(k) ?? null,
          set: () => { throw new Error('Read-only worker secret adapter'); },
          delete: () => false,
        },
        nodeId,
      );
    } catch {
      // A machine with an id that no token can be kept for has none.
      return null;
    }
  };

  /** The error with which another machine, or this one, takes a step that `nodeId` never got. */
  const neverGotStep = (nodeId: string, fencingToken: number, message: string): Error => {
    const Ctor = getDaemon().live.optInRuntimes.workflows?.RemoteWorkerDisconnectedError;
    return Ctor ? new Ctor(nodeId, fencingToken, message) : new Error(message);
  };

  /**
   * Runs a step on a machine whose access token was set by hand, over HTTP. The step goes on there when the connection
   * breaks or GoodVibes ends here, and what came of it is asked for until that machine tells it.
   */
  const runStepOverHttp = async (input: {
    readonly svc: ClusterService;
    readonly leases: ClusterJobLeaseManager;
    readonly elsewhere: JobsElsewhere;
    readonly lease: JobLeaseRecord;
    readonly token: string;
    /** Left out for a step that was given to that machine before GoodVibes was restarted here. */
    readonly params?: Readonly<Record<string, unknown>> | undefined;
    readonly signal: AbortSignal | undefined;
    readonly context: WorkflowStepRunContext;
    readonly unreached: (message: string) => Error;
  }): Promise<string> => {
    const { svc, leases, elsewhere, lease, token, params, signal, context } = input;
    const { workerNodeId } = lease;
    const label = elsewhere.labelOf(workerNodeId);
    const find = (): ClusterNodeRecord | undefined => svc.coordinator.listNodes().find((n) => n.id === workerNodeId);
    if (params) {
      const node = find();
      if (!node || !isClusterNodeAwake(node)) {
        const message = `${label} is turned off or asleep.`;
        endLease(leases, lease, { ok: false, error: message });
        throw input.unreached(message);
      }
    }
    // The Stop goes there on its own, also when that machine can't be reached at the moment.
    const waiting = new AbortController();
    const onAbort = (): void => {
      waiting.abort(new StoppedWaitingError(''));
      if (!mayStopSteps()) return;
      context.onWaiting?.(undefined);
      void elsewhere.stopStep(lease).catch(() => {});
    };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
    const renew = (): void => leases.extendLeases(lease.leaseTtlMs, lease.jobId);
    renew();
    const renewal = setInterval(renew, LEASE_RENEWAL_MS);
    let isLost = false;
    let isAway = false;
    let isAsking = false;
    const sayWaiting = (): void => {
      if (waiting.signal.aborted) return;
      context.onWaiting?.(isAway ? elsewhere.awayNotice(workerNodeId) : isAsking ? elsewhere.waitNotice(workerNodeId) : undefined);
    };
    try {
      const result = await postToWorker({
        find,
        label,
        token,
        method: 'workflows.executeStep',
        params: { ...params, fencingEpoch: lease.fencingEpoch },
        signal: waiting.signal,
        named: { callId: callNameOf(lease), madeAt: params ? undefined : lease.claimedAt },
        silenceMs: Infinity,
        onConnection: (isThere) => {
          isAway = !isThere;
          sayWaiting();
        },
        onAsking: (isAskingNow) => {
          isAsking = isAskingNow;
          sayWaiting();
        },
        unreached: (err) => input.unreached(redactKnownValues(err instanceof Error ? err.message : String(err), [token])),
        lost: () => {
          if (waiting.signal.aborted) return new Error('Workflow cancelled');
          isLost = true;
          return elsewhere.stepLost(lease);
        },
      });
      endLease(leases, lease, { ok: true, result });
      return elsewhere.stepText(result, context);
    } catch (err) {
      // What was stopped or cut off by the end of GoodVibes is not over, and what was lost did not fail.
      if (isLost) leases.giveUp(lease.jobId);
      else if (!waiting.signal.aborted && mayStopSteps()) {
        endLease(leases, lease, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          ...(err instanceof RefusedError && err.code === 'STEP_GIVEN_UP' ? { result: { isGivenUp: true } } : {}),
        });
      }
      throw err;
    } finally {
      clearInterval(renewal);
      signal?.removeEventListener('abort', onAbort);
      if (!waiting.signal.aborted) context.onWaiting?.(undefined);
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
    selectNode: async ({ placement, excludeNodeIds, minFencingToken, mayRunHere, signal, context }) => {
      const svc = clusterService;
      const clusterRt = getDaemon().live.optInRuntimes.cluster;
      if (!svc || !clusterRt) return { whyNone: LINK_IS_OFF };
      const fencingToken = Math.max(1, minFencingToken);
      const canReach = reachesForStep(svc, clusterRt);
      const namedId = machineIdOf(svc, placement.nodeId?.trim());
      if (namedId === svc.group.nodeId) return null;
      if (namedId && excludeNodeIds.includes(namedId)) return null;
      if (namedId) await untilLinked(svc, namedId, canReach, signal);
      if (namedId) await lookForSilent(svc, (id) => id === namedId && isByHand(clusterRt, id), signal);
      const whyNone = namedId && whyNotFree(svc, namedId, canReach);
      if (whyNone) return { whyNone };
      const { requiredCapabilities } = placement;
      const nodeIds = namedId ? [namedId] : await nodesForStep(svc, clusterRt, { requiredCapabilities, excludeNodeIds, signal });
      const projects = getDaemon().sink.listProjects();
      const project = context?.projectId ? projects.find((p) => p.id === context.projectId) : projects.length === 1 ? projects[0] : undefined;
      if (!project) return null;
      const at = await nodeWithProject({ project, nodeIds, isNamed: Boolean(namedId), mayRunHere, canReach, signal, onWaiting: context?.onWaiting });
      return 'whyNone' in at ? at : { nodeId: at.nodeId, name: machineName(svc, at.nodeId), fencingToken, projectId: at.projectId };
    },
    executeRemoteStep: async ({ runId, step, nodeId, fencingToken, projectId, priorOutputs, signal, context }) => {
      const daemon = getDaemon();
      const unreached = (message: string): Error => neverGotStep(nodeId, fencingToken, message);
      const clusterRt = daemon.live.optInRuntimes.cluster;
      if (!clusterService || !jobLeaseManager || !jobsElsewhere || !clusterRt) {
        throw unreached('The link between the machines is turned off.');
      }
      const svc = clusterService;
      const leases = jobLeaseManager;
      const elsewhere = jobsElsewhere;
      const token = workerTokenOf(clusterRt, nodeId);
      // Without the id its project has there it could not be reached when it was chosen.
      if (!projectId || (!token && !svc.isPeerReachableOnMesh(nodeId))) {
        throw unreached(`${elsewhere.labelOf(nodeId)} is not connected.`);
      }
      const params = {
        runId,
        stepId: step.id,
        stepName: step.name,
        ...(step.kind && step.kind !== 'approval' ? { kind: step.kind } : {}),
        prompt: step.prompt,
        ...(step.toolName ? { toolName: step.toolName } : {}),
        ...(step.toolInput ? { toolInput: step.toolInput } : {}),
        projectId,
        ...(step.timeoutMs !== undefined ? { timeoutMs: step.timeoutMs } : {}),
        priorOutputs: readableOutputs(priorOutputs),
      };
      // The hooks of that machine run there, before its session begins.
      const here = daemon.resolveTargetProject(context.projectId, `run workflow step "${step.name}"`);
      const isTool = step.kind === 'tool';
      const tellWarnings = await daemon.runPreSessionHooks({
        projectId: here.id,
        title: `Workflow${isTool ? ' tool' : ''}: ${step.name}`,
        cwd: here.path,
        source: isTool ? 'workflow-tool' : 'workflow',
      });
      // The step has no session here.
      if (context.callerSessionId) tellWarnings(context.callerSessionId, true);
      if (signal?.aborted) throw new Error('Workflow cancelled');
      const lease = leases.claimJob({
        jobId: stepJobId({ runId, stepId: step.id, fencingToken }, token),
        sessionId: `workflow:${runId}`,
        ownerNodeId: svc.group.nodeId,
        workerNodeId: nodeId,
        minFencingEpoch: fencingToken,
      });
      const from = stepStartedFrom(daemon, context);
      if (token) {
        const { sources, incomplete } = stepReadTexts(daemon, context);
        const startedFrom: StartedFrom = {
          ...from,
          texts: { sources: sources.map(({ surface, origin, text }) => ({ surface, origin, text })), incomplete },
        };
        return runStepOverHttp({ svc, leases, elsewhere, lease, token, params: { ...params, startedFrom }, signal, context, unreached });
      }

      const outcome = elsewhere.awaitStep(lease, signal, context, mayStopSteps);
      try {
        leases.sendClaim(svc.group, {
          kind: 'job.claim',
          jobId: lease.jobId,
          sessionId: lease.sessionId,
          ownerNodeId: lease.ownerNodeId,
          workerNodeId: nodeId,
          fencingEpoch: lease.fencingEpoch,
          leaseTtlMs: lease.leaseTtlMs,
          method: 'workflows.executeStep',
          params: { ...params, startedFrom: from },
          issuedAt: daemon.clockNow(),
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        endLease(leases, lease, { ok: false, error: message });
        await outcome.catch(() => {});
        throw unreached(message);
      }
      sendReadTexts(lease, lease.jobId, from.level?.permissionMode ?? 'plan', stepReadTexts(daemon, context));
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
      const lease = jobOfStep(jobLeaseManager, { runId, stepId, fencingToken });
      if (!lease) return undefined;
      if (lease.status === 'completed') return Promise.resolve(jobsElsewhere.stepText(lease.result, context));
      if (lease.status === 'failed') return Promise.reject(jobsElsewhere.stepFailed(lease));
      if (!isOverToken(lease)) {
        return lease.status === 'active' || lease.status === 'paused'
          ? jobsElsewhere.awaitStep(lease, signal, context, mayStopSteps)
          : Promise.reject(jobsElsewhere.stepLost(lease));
      }
      const token = clusterService && workerTokenOf(clusterRt, nodeId);
      if (!clusterService || !token || !wentWith(lease, token)) return Promise.reject(jobsElsewhere.stepLost(lease));
      return runStepOverHttp({
        svc: clusterService,
        leases: jobLeaseManager,
        elsewhere: jobsElsewhere,
        lease,
        token,
        signal,
        context,
        unreached: (message) => neverGotStep(nodeId, fencingToken, message),
      });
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
    tellElsewhere,
    chats,
    answerFor: (parentSessionId, sessionId, content) => {
      if (tellMayStillFinish(getDaemon(), parentSessionId, sessionId)) return `${content}\n\n${RESULT_TO_COME}`;
      jobs?.elsewhere.noteAnswered(parentSessionId, sessionId);
      return content;
    },
    stopElsewhere: (sessionId) => jobsElsewhere?.stop(sessionId) === true,
    turnElsewhere: (sessionId) => jobsElsewhere?.turnOf(sessionId),
    toolOutputs: async (sessionId, turnId, callIds) => {
      const { sink } = getDaemon();
      const kept = sink.getToolOutputs(sessionId, turnId, callIds);
      if (kept.length > 0) return kept;
      // It can be a copy of the agent's chat, or a copy of that.
      for (let chat = sink.getSession(sessionId); chat; chat = chat.parentSessionId === undefined ? undefined : sink.getSession(chat.parentSessionId)) {
        const reply = replyOf(sink.replyOfTurn(chat.id, turnId)?.id);
        if (!reply) continue;
        if (!jobs) throw new Error('The link to the other machines is off, and it is only kept on the one the agent worked on.');
        const wanted = { agentId: chat.id, turnId, callIds: [...callIds] };
        // The chat can have come to the machine that its agent worked on.
        const here = jobs.here.outputsOf(wanted);
        return here.length > 0 ? here : jobs.elsewhere.outputsOf(reply.jobId, wanted);
      }
      return kept;
    },
    jobStateOf: (sessionId) => (jobs?.here.has(sessionId) ? 'open' : jobLeaseManager?.isWorkerSession(sessionId) ? 'over' : undefined),
    goOnWithJobs: () => jobs?.here.goOn(),
    trySpawnRemoteDelegatedSession,
    startOnLeader,
    takeCiFailure: async (failure, mayRepair, lookUp) => {
      if (ciFailures) return ciFailures.take(failure, mayRepair, lookUp);
      // The other machines may ask about it once the link is on.
      const known = getDaemon().live.ciWatchService?.knownFailures;
      if (mayRepair) known?.noteTakenHere(failure.runs);
      else known?.noteTold(failure.runs);
      return true;
    },
    tellCiRepairStopped: (branch) => ciFailures?.tellStopped(branch),
    messages,
    branchWatchedElsewhere: (sessionId) => jobs?.here.branchOf(sessionId),
    createWorkflowRemoteStepExecutor,
    publishMemoryDelta,
    dispose,
  };
}
