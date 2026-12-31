import { Database } from 'bun:sqlite';
import { describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import type { AgentDriver } from '@goodvibes/driver-core';
import {
  ClusterJobLeaseManager,
  ClusterService,
  FakeClusterClock,
  MemoryClusterMesh,
  MemoryReplicationBridge,
  SessionReplicationManager,
  settingsInParts,
  assertNoRawSecretInReplica,
  classifyConfigPath,
  computeEffectiveSessionPermissionMode,
  createEphemeralClusterSecretStore,
  generateNodeKeyBundle,
  getWorkerAuthToken,
  isEffectivelyRevoked,
  sendMeshExecutionFrame,
  type ClusterTransport,
  type JobClaimFrame,
  type JobResultFrame,
} from '@goodvibes/mod-cluster';
import { ExposureTracker } from '@goodvibes/policy';
import { createDaemonClusterBridges, type ClusterBridgeDaemonPort } from './cluster-bridges.ts';
import { startDaemon } from './server.ts';
import { SessionWaits } from './session-waits.ts';
import {
  createApprovalAwareStepTimeout,
  createPausableStepTimeout,
  type PausableTimerClock,
} from './turn-pipeline.ts';

async function waitForCondition(predicate: () => boolean): Promise<void> {
  while (!predicate()) await new Promise<void>((resolve) => setImmediate(resolve));
}

function createStubDriver(): AgentDriver {
  const capabilities = {
    streaming: true,
    tools: false,
    steer: false,
    rollback: false,
    usageProbe: false,
  };
  return {
    id: 'native',
    displayName: 'Stub Worker Driver',
    capabilities,
    async probeStatus() {
      return {
        id: 'native',
        displayName: 'Stub Worker Driver',
        installed: true,
        authenticated: true,
        models: ['stub'],
        capabilities,
      };
    },
    async startSession(opts) {
      return {
        driverId: 'native',
        sessionId: opts.sessionId,
        async sendTurn(prompt, callbacks) {
          const out = `worker-executed:${prompt}`;
          callbacks.onDelta(out);
          return { content: out, cancelled: false };
        },
        async interrupt() {},
        async stop() {},
      };
    },
  };
}

describe('cluster-bridges workstream 3: inbound job.claim execution', () => {
  test('executes inbound delegate.spawn and workflows.executeStep job.claim frames over encrypted mesh and emits fenced job.result back', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-cluster-bridge-w3-'));
    const projDir = join(dir, 'repo');
    mkdirSync(projDir, { recursive: true });

    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir: dir,
      writeDiscoveryFile: false,
      customDrivers: [createStubDriver()],
      managedPolicy: null,
    });

    const ownerDb = new Database(':memory:');
    const mesh = new MemoryClusterMesh();
    const ownerCluster = new ClusterService(ownerDb, {
      nodeId: 'owner-node-0',
      secretStore: createEphemeralClusterSecretStore(),
      transport: mesh.attach('owner-node-0'),
    });
    const workerCluster = new ClusterService(daemon.sink.db, {
      nodeId: 'worker-node-1',
      secretStore: createEphemeralClusterSecretStore(),
      transport: mesh.attach('worker-node-1'),
    });

    try {
      const proj = daemon.engine.upsertProject({ name: 'Worker Repo', path: projDir });

      // Enable mod-workflows so workflows.executeStep is registered on this worker daemon
      const wfEnable = await fetch(`${daemon.url}/api/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${daemon.token}` },
        body: JSON.stringify({ method: 'modules.setEnabled', params: { moduleId: 'mod-workflows', enabled: true } }),
      });
      expect(wfEnable.ok).toBe(true);

      // Pair owner-node-0 and worker-node-1 into a real AEAD-encrypted cluster group
      const created = await ownerCluster.group.createGroup({ name: 'test-mesh' });
      const workerKeys = generateNodeKeyBundle();
      const admission = await ownerCluster.group.admitMember({
        joinKey: created.joinKey,
        candidateNodeId: 'worker-node-1',
        candidateLabel: 'Worker 1',
        candidateVersion: '4.4.0',
        candidatePublicKeys: {
          identityPublicPem: workerKeys.identityPublicPem,
          agreementPublicPem: workerKeys.agreementPublicPem,
        },
      });
      expect(admission.ok).toBe(true);
      if (!admission.ok) throw new Error(admission.reason);
      expect(workerCluster.group.joinFromAdmissionBundle({ nodeKeys: workerKeys, bundle: admission.bundle }).ok).toBe(true);

      const receivedResults: JobResultFrame[] = [];
      const unsubOwner = ownerCluster.group.onEnvelope((env) => {
        if (env.kind === 'job.result' && env.payload && typeof env.payload === 'object') {
          receivedResults.push(env.payload as JobResultFrame);
        }
      });

      const workerExposure = new ExposureTracker();
      const limits = new Map<string, object>();
      const unattended: string[] = [];
      const daemonPort: ClusterBridgeDaemonPort = {
        agentModels: { forAgent: async (named) => named },
        sink: daemon.sink,
        dataDir: daemon.dataDir,
        sessionWaits: new SessionWaits(daemon.sink),
        engine: daemon.engine,
        policy: daemon.engine.policy,
        exposure: workerExposure,
        registry: daemon.registry,
        fleet: daemon.fleet,
        tools: daemon.tools,
        secrets: daemon.secrets,
        managedPolicy: null,
        clockNow: () => Date.now(),
        assertDriverAllowedByManagedPolicy: () => {},
        resolveTargetProject: () => proj,
        narrowSessionCeiling: (sessionId, _source, limit) => { limits.set(sessionId, { ...limits.get(sessionId), ...limit }); },
        releaseDelegatedChild: () => {},
        markDelegatedChild: () => {},
        isTriggerOrigin: () => false,
        markTriggerOrigin: (sessionId) => { unattended.push(sessionId); },
        markAnsweredByUser: () => {},
        isAnsweredByUser: () => false,
        isUnattended: () => false,
        runPreSessionHooks: async () => () => {},
        delegationDepth: new Map<string, number>(),
      whenToolsReady: async () => {},
        programActivities: { showElsewhere: () => {} },
        pausedFleetSessions: new Set<string>(),
        cutOffWork: { hasStarted: false, goOnWithJob: () => undefined, settle: () => {} },
        live: {
          daemonStopped: false,
          ciWatchService: null,
          ownerProfileStore: null,
          optInRuntimes: {
            remoteAccess: null,
            memory: null,
            workflows: null,
            knowledge: null,
            skills: null,
            ciWatch: null,
            ownerProfile: null,
            cluster: {
              assertNoRawSecretInReplica,
              classifyConfigPath,
              isEffectivelyRevoked,
              ClusterJobLeaseManager,
              computeEffectiveSessionPermissionMode,
              getWorkerAuthToken,
              MemoryReplicationBridge,
              sendMeshExecutionFrame,
              SessionReplicationManager,
              settingsInParts,
            },
          },
        },
      };

      const bridges = createDaemonClusterBridges(() => daemonPort);
      bridges.onClusterReady(workerCluster);

      try {
        // 1. Dispatch encrypted `job.claim` for `delegate.spawn` from owner -> worker
        const delegateClaim: JobClaimFrame = {
          kind: 'job.claim',
          jobId: 'cjob_test_1',
          sessionId: 'owner_sess_1',
          ownerNodeId: 'owner-node-0',
          workerNodeId: 'worker-node-1',
          fencingEpoch: 1,
          leaseTtlMs: 30_000,
          method: 'delegate.spawn',
          params: {
            projectId: proj.id,
            title: 'Remote Analysis',
            prompt: 'analyze-cluster-task',
            driverId: 'native',
            permissionCeiling: 'plan',
            startedFrom: {
              exposure: [{ surface: 'web', origin: 'https://read.example.test' }],
              turnInputParty: { party: 'other', who: 'somebody' },
              isTriggerOrigin: true,
              isInteractiveOwner: false,
            },
          },
          permissionCeiling: 'plan',
          issuedAt: Date.now(),
        };
        sendMeshExecutionFrame(ownerCluster.group, delegateClaim, 'worker-node-1');

        await waitForCondition(() => receivedResults.some((r) => r.jobId === 'cjob_test_1'));
        // The agent is held to the rules of the session that started it.
        const agentHere = daemon.sink.listSessions().find((s) => s.title === 'Remote Analysis')!;
        expect(workerExposure.get(agentHere.id)).toMatchObject([{ surface: 'web', origin: 'https://read.example.test' }]);
        expect(limits.get(agentHere.id)).toMatchObject({ permissionMode: 'plan', turnInputParty: { party: 'other', who: 'somebody' } });
        expect(unattended).toEqual([agentHere.id]);
        const delegateResult = receivedResults.find((r) => r.jobId === 'cjob_test_1')!;
        expect(delegateResult.ok).toBe(true);
        expect(delegateResult.fencingEpoch).toBe(1);
        expect((delegateResult.result as { output?: string })?.output).toContain('worker-executed:analyze-cluster-task');
        // The same job once more, as after a break of the link, is not done a second time.
        sendMeshExecutionFrame(ownerCluster.group, delegateClaim, 'worker-node-1');

        // 2. Dispatch encrypted `job.claim` for `workflows.executeStep` from owner -> worker
        const wfClaim: JobClaimFrame = {
          kind: 'job.claim',
          jobId: 'wf_run1_step1_1',
          sessionId: 'workflow:run1',
          ownerNodeId: 'owner-node-0',
          workerNodeId: 'worker-node-1',
          fencingEpoch: 2,
          leaseTtlMs: 30_000,
          method: 'workflows.executeStep',
          params: {
            projectId: proj.id,
            runId: 'run1',
            stepId: 'step1',
            stepName: 'Remote Step',
            prompt: 'run-remote-workflow-step',
            priorOutputs: {},
          },
          issuedAt: Date.now(),
        };
        sendMeshExecutionFrame(ownerCluster.group, wfClaim, 'worker-node-1');

        await waitForCondition(() => receivedResults.some((r) => r.jobId === 'wf_run1_step1_1'));
        const wfResult = receivedResults.find((r) => r.jobId === 'wf_run1_step1_1')!;
        expect(wfResult.ok).toBe(true);
        expect(wfResult.fencingEpoch).toBe(2);
        expect(String(wfResult.result)).toContain('worker-executed:');
        expect(daemon.sink.listSessions().filter((s) => s.title === 'Remote Analysis')).toHaveLength(1);
      } finally {
        unsubOwner();
        bridges.dispose();
      }
    } finally {
      await workerCluster.dispose();
      await ownerCluster.dispose();
      ownerDb.close();
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('fails fast outside a mesh group, refreshes liveness on heartbeats/mesh traffic, and cleans up delegated sessions whose worker is not heard of in time', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-cluster-lifecycle-'));
    const projDir = join(dir, 'repo');
    mkdirSync(projDir, { recursive: true });

    const clock = new FakeClusterClock(1_767_120_000_000);
    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir: dir,
      writeDiscoveryFile: false,
      customDrivers: [createStubDriver()],
      managedPolicy: null,
    });

    const mesh = new MemoryClusterMesh();
    const baseOwnerTransport = mesh.attach('owner-node-life');
    const disconnectHandlers = new Set<(peerId: string) => void>();
    const ownerTransport: ClusterTransport = {
      send: (peerId, raw) => baseOwnerTransport.send(peerId, raw),
      onMessage: (handler) => baseOwnerTransport.onMessage(handler),
      close: () => {
        disconnectHandlers.clear();
        baseOwnerTransport.close();
      },
      onPeerDisconnected: (handler) => {
        disconnectHandlers.add(handler);
        return () => {
          disconnectHandlers.delete(handler);
        };
      },
    };
    const triggerPeerDisconnect = (peerId: string): void => {
      for (const fn of [...disconnectHandlers]) fn(peerId);
    };

    const ownerCluster = new ClusterService(daemon.sink.db, {
      nodeId: 'owner-node-life',
      clock,
      heartbeatIntervalMs: 0,
      secretStore: createEphemeralClusterSecretStore(),
      transport: ownerTransport,
    });
    const workerDb = new Database(':memory:');
    const workerCluster = new ClusterService(workerDb, {
      nodeId: 'worker-node-life',
      clock,
      heartbeatIntervalMs: 0,
      secretStore: createEphemeralClusterSecretStore(),
      transport: mesh.attach('worker-node-life'),
    });

    const releasedChildren: string[] = [];
    const markedChildren: string[] = [];
    const proj = daemon.engine.upsertProject({ name: 'Lifecycle Repo', path: projDir });

    const daemonPort: ClusterBridgeDaemonPort = {
      agentModels: { forAgent: async (named) => named },
      sink: daemon.sink,
      dataDir: daemon.dataDir,
      sessionWaits: new SessionWaits(daemon.sink),
      engine: daemon.engine,
      policy: daemon.engine.policy,
      exposure: new ExposureTracker(),
      registry: daemon.registry,
      fleet: daemon.fleet,
      tools: daemon.tools,
      secrets: daemon.secrets,
      managedPolicy: null,
      clockNow: () => clock.now(),
      assertDriverAllowedByManagedPolicy: () => {},
      resolveTargetProject: () => proj,
      narrowSessionCeiling: () => {},
      releaseDelegatedChild: (sid) => { releasedChildren.push(sid); },
      markDelegatedChild: (sid) => { markedChildren.push(sid); },
      isTriggerOrigin: () => false,
      markTriggerOrigin: () => {},
      markAnsweredByUser: () => {},
      isAnsweredByUser: () => false,
      isUnattended: () => false,
      runPreSessionHooks: async () => () => {},
      delegationDepth: new Map<string, number>(),
      whenToolsReady: async () => {},
      programActivities: { showElsewhere: () => {} },
      pausedFleetSessions: new Set<string>(),
      cutOffWork: { hasStarted: false, goOnWithJob: () => undefined, settle: () => {} },
      live: {
        daemonStopped: false,
        ciWatchService: null,
        ownerProfileStore: null,
        optInRuntimes: {
          remoteAccess: null,
          memory: null,
          workflows: null,
          knowledge: null,
          skills: null,
          ciWatch: null,
          ownerProfile: null,
          cluster: {
            assertNoRawSecretInReplica,
            classifyConfigPath,
            isEffectivelyRevoked,
            ClusterJobLeaseManager,
            computeEffectiveSessionPermissionMode,
            getWorkerAuthToken,
            MemoryReplicationBridge,
            sendMeshExecutionFrame,
            SessionReplicationManager,
            settingsInParts,
          },
        },
      },
    };

    const bridges = createDaemonClusterBridges(() => daemonPort);
    bridges.onClusterReady(ownerCluster);

    try {
      // Register worker BEFORE joining any mesh group
      ownerCluster.coordinator.registerNode({
        id: 'worker-node-life',
        label: 'GPU Worker',
        endpoint: 'https://worker-life.example.test:4878',
        capabilities: ['gpu'],
      });

      const sessionsBefore = daemon.sink.listSessions().length;

      // 1. Delegating outside a mesh group with fallbackLocal: false MUST fail fast without creating a stuck session
      await expect(
        bridges.trySpawnRemoteDelegatedSession({
          projectId: proj.id,
          title: 'Should Fail Outside Group',
          prompt: 'do remote work',
          placement: { requiredCapabilities: ['gpu'], fallbackLocal: false },
        }),
      ).rejects.toThrow('This machine is not in a group with others.');
      expect(daemon.sink.listSessions().length).toBe(sessionsBefore);
      expect(markedChildren.length).toBe(0);

      // With fallbackLocal: true, it is to run here, and says why
      const fallbackRes = await bridges.trySpawnRemoteDelegatedSession({
        projectId: proj.id,
        title: 'Fallback Local',
        prompt: 'fallback',
        placement: { requiredCapabilities: ['gpu'], fallbackLocal: true },
      });
      expect(fallbackRes).toEqual({ whyHere: 'This machine is not in a group with others, so it runs here.' });

      // 2. Pair owner & worker into an active mesh group
      const created = await ownerCluster.group.createGroup({ name: 'life-mesh' });
      const workerKeys = generateNodeKeyBundle();
      const admission = await ownerCluster.group.admitMember({
        joinKey: created.joinKey,
        candidateNodeId: 'worker-node-life',
        candidateLabel: 'GPU Worker',
        candidateVersion: '4.4.0',
        candidatePublicKeys: {
          identityPublicPem: workerKeys.identityPublicPem,
          agreementPublicPem: workerKeys.agreementPublicPem,
        },
      });
      expect(admission.ok).toBe(true);
      if (!admission.ok) throw new Error(admission.reason);
      expect(workerCluster.group.joinFromAdmissionBundle({ nodeKeys: workerKeys, bundle: admission.bundle }).ok).toBe(true);
      workerCluster.group.onEnvelope(({ kind, senderId, payload }) => {
        if (kind !== 'project.ask') return;
        const { askId } = payload as { readonly askId: string };
        workerCluster.group.sendEnvelope('project.answer', { askId, projectId: 'proj_there' }, senderId);
      });

      // 3. Partition network & advance clock past 60s -> worker becomes stale; heal & emit mesh heartbeat -> owner refreshes liveness!
      mesh.setPartition('owner-node-life', 'worker-node-life', true);
      clock.advance(75_000);
      expect(ownerCluster.coordinator.listNodes().find((n) => n.id === 'worker-node-life')?.online).toBe(false);

      mesh.setPartition('owner-node-life', 'worker-node-life', false);
      expect(workerCluster.emitHeartbeatNow()).toBe(true);
      const refreshed = ownerCluster.coordinator.listNodes().find((n) => n.id === 'worker-node-life');
      expect(refreshed?.online).toBe(true);
      expect(refreshed?.lastHeartbeatAt).toBe(clock.now());

      // 4. A lost connection alone ends nothing; a worker that is not heard of in time frees the session & subagent slot
      const spawned1 = await bridges.trySpawnRemoteDelegatedSession({
        projectId: proj.id,
        title: 'Remote Task 1',
        prompt: 'run task 1',
        targetNodeId: 'worker-node-life',
      });
      if (!spawned1 || !('sessionId' in spawned1)) throw new Error('It did not start on the other machine.');
      const child1Id = spawned1.sessionId;
      expect(daemon.sink.getSession(child1Id)?.status).toBe('running');
      expect(markedChildren).toContain(child1Id);

      triggerPeerDisconnect('worker-node-life');
      expect(bridges.reconcileStaleWorkers()).toEqual([]);
      expect(daemon.sink.getSession(child1Id)?.status).toBe('running');
      expect(releasedChildren).not.toContain(child1Id);

      clock.advance(31_000);
      expect(bridges.reconcileStaleWorkers()).toEqual(['worker-node-life']);
      expect(daemon.sink.getSession(child1Id)?.status).toBe('idle');
      expect(daemon.sink.getSession(child1Id)?.activeTurnId).toBeNull();
      expect(releasedChildren).toContain(child1Id);
      expect(daemon.fleet.getProcessNode(`sub_${child1Id}`)?.status).toBe('error');
      const child1Msgs = daemon.sink.listMessages(child1Id);
      expect(child1Msgs.findLast((m) => m.role === 'assistant')).toMatchObject({ deliveryState: 'failed', error: expect.stringContaining('could not be reached') });

      // 5. Spawn second remote delegated session -> partition & advance clock past heartbeat/lease timeout -> reconcileStaleWorkers cleans up!
      expect(workerCluster.emitHeartbeatNow()).toBe(true);
      const spawned2 = await bridges.trySpawnRemoteDelegatedSession({
        projectId: proj.id,
        title: 'Remote Task 2',
        prompt: 'run task 2',
        targetNodeId: 'worker-node-life',
      });
      if (!spawned2 || !('sessionId' in spawned2)) throw new Error('It did not start on the other machine.');
      const child2Id = spawned2.sessionId;
      expect(daemon.sink.getSession(child2Id)?.status).toBe('running');

      mesh.setPartition('owner-node-life', 'worker-node-life', true);
      clock.advance(70_000);
      const cleanedWorkers = bridges.reconcileStaleWorkers();
      expect(cleanedWorkers).toContain('worker-node-life');
      expect(daemon.sink.getSession(child2Id)?.status).toBe('idle');
      expect(releasedChildren).toContain(child2Id);
      expect(daemon.fleet.getProcessNode(`sub_${child2Id}`)?.status).toBe('error');
    } finally {
      bridges.dispose();
      await workerCluster.dispose();
      await ownerCluster.dispose();
      workerDb.close();
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('a machine that joins a group keeps its never-run rules and gets those of the group', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gv-cluster-rules-'));
  const start = (name: string): ReturnType<typeof startDaemon> => startDaemon({
    host: '127.0.0.1', port: 0, dataDir: join(dir, name), writeDiscoveryFile: false, customDrivers: [createStubDriver()], managedPolicy: null,
  });
  const first = await start('first');
  const second = await start('second');
  const call = async (daemon: typeof first, method: string, params: Readonly<Record<string, unknown>> = {}): Promise<Record<string, unknown>> => {
    const res = await fetch(`${daemon.url}/api/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${daemon.token}` },
      body: JSON.stringify({ method, params }),
    });
    const body = await res.json() as { readonly result: Record<string, unknown> };
    expect(res.ok).toBe(true);
    return body.result;
  };
  try {
    for (const daemon of [first, second]) await call(daemon, 'modules.setEnabled', { moduleId: 'mod-cluster', enabled: true });
    await call(first, 'permissions.neverRun.add', { pattern: 'terraform destroy' });
    await call(second, 'permissions.neverRun.add', { pattern: 'dropdb' });
    const { joinKey } = await call(first, 'cluster.group.create', { name: 'mine' });
    const { text: request } = await call(second, 'cluster.group.request');
    const { text: answer } = await call(first, 'cluster.group.admit', { request, joinKey });
    await call(second, 'cluster.group.join', { answer, joinKey });
    const rules = second.engine.policy.listNeverRunPatterns().map(({ pattern }) => pattern).sort();
    expect(rules).toEqual(['dropdb', 'terraform destroy']);
    // What it tells the group next
    const { entries } = await call(second, 'cluster.config.get') as { readonly entries: Readonly<Record<string, { readonly value: { readonly pattern: string } }>> };
    const shared = Object.entries(entries).filter(([path]) => path.startsWith('permissions.neverRun.')).map(([, { value }]) => value.pattern);
    expect(shared.sort()).toEqual(rules);
  } finally {
    await second.stop();
    await first.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('cluster-bridges & turn-pipeline R424-B2: project identity, subagent caps, and approval-pausable workflow timeouts', () => {
  test('work for another machine is done in the same repository there, wherever it lies, and never in another project', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-cluster-proj-id-'));
    const alphaDir = join(dir, 'alpha');
    const alphaThere = join(dir, 'there', 'renamed');
    const betaDir = join(dir, 'beta');
    const betaThere = join(dir, 'there', 'beta');
    mkdirSync(alphaDir, { recursive: true });
    mkdirSync(betaDir, { recursive: true });
    mkdirSync(betaThere, { recursive: true });
    const git = (...args: string[]): void => {
      execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', ...args], { cwd: alphaDir, stdio: 'pipe' });
    };
    git('init', '-q');
    git('commit', '-q', '--allow-empty', '-m', 'start');
    git('clone', '-q', alphaDir, alphaThere);

    const ownerDaemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir: join(dir, 'owner-data'),
      writeDiscoveryFile: false,
      customDrivers: [createStubDriver()],
      managedPolicy: null,
    });
    const workerDaemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir: join(dir, 'worker-data'),
      writeDiscoveryFile: false,
      customDrivers: [createStubDriver()],
      managedPolicy: null,
    });

    const mesh = new MemoryClusterMesh();
    const ownerCluster = new ClusterService(ownerDaemon.sink.db, {
      nodeId: 'owner-proj-node',
      secretStore: createEphemeralClusterSecretStore(),
      transport: mesh.attach('owner-proj-node'),
    });
    const workerCluster = new ClusterService(workerDaemon.sink.db, {
      nodeId: 'worker-proj-node',
      secretStore: createEphemeralClusterSecretStore(),
      transport: mesh.attach('worker-proj-node'),
    });

    const narrowedOnWorker: unknown[] = [];
    const makePort = (
      d: Awaited<ReturnType<typeof startDaemon>>,
      fallbackProj: { id: string; name: string; path: string; createdAt: number; updatedAt: number },
    ): ClusterBridgeDaemonPort => ({
      agentModels: { forAgent: async (named) => named },
      sink: d.sink,
      dataDir: d.dataDir,
      sessionWaits: new SessionWaits(d.sink),
      engine: d.engine,
      policy: d.engine.policy,
      exposure: new ExposureTracker(),
      registry: d.registry,
      fleet: d.fleet,
      tools: d.tools,
      secrets: d.secrets,
      managedPolicy: null,
      clockNow: () => Date.now(),
      assertDriverAllowedByManagedPolicy: () => {},
      resolveTargetProject: (explicitId) => {
        if (explicitId) {
          const hit = d.sink.listProjects().find((p) => p.id === explicitId);
          if (hit) return hit;
        }
        return fallbackProj;
      },
      narrowSessionCeiling: (_sessionId, _sourceSessionId, limit) => {
        if (d === workerDaemon) narrowedOnWorker.push(limit);
      },
      releaseDelegatedChild: () => {},
      markDelegatedChild: () => {},
      isTriggerOrigin: () => false,
      markTriggerOrigin: () => {},
      markAnsweredByUser: () => {},
      isAnsweredByUser: () => false,
      isUnattended: () => false,
      runPreSessionHooks: async () => () => {},
      delegationDepth: new Map<string, number>(),
      whenToolsReady: async () => {},
      programActivities: { showElsewhere: () => {} },
      pausedFleetSessions: new Set<string>(),
      cutOffWork: { hasStarted: false, goOnWithJob: () => undefined, settle: () => {} },
      live: {
        daemonStopped: false,
        ciWatchService: null,
        ownerProfileStore: null,
        optInRuntimes: {
          remoteAccess: null,
          memory: null,
          workflows: null,
          knowledge: null,
          skills: null,
          ciWatch: null,
          ownerProfile: null,
          cluster: {
            assertNoRawSecretInReplica,
            classifyConfigPath,
            isEffectivelyRevoked,
            ClusterJobLeaseManager,
            computeEffectiveSessionPermissionMode,
            getWorkerAuthToken,
            MemoryReplicationBridge,
            sendMeshExecutionFrame,
            SessionReplicationManager,
            settingsInParts,
          },
        },
      },
    });

    try {
      const ownerProj = ownerDaemon.engine.upsertProject({ name: 'Project Alpha', path: alphaDir });
      const ownerProjBeta = ownerDaemon.engine.upsertProject({ name: 'Project Beta', path: betaDir });
      const workerProjAlpha = workerDaemon.engine.upsertProject({ name: 'Renamed', path: alphaThere });
      const workerProjBeta = workerDaemon.engine.upsertProject({ name: 'Project Beta', path: betaThere });
      // Make Beta the most recently updated session on the worker so any silent fallback would pick Beta!
      workerDaemon.engine.createSession({ projectId: workerProjBeta.id, title: 'Recent Beta Session' });

      ownerCluster.coordinator.registerNode({
        id: 'worker-proj-node',
        label: 'Multi-Project Worker',
        endpoint: 'https://worker-proj.example.test:4878',
        capabilities: ['gpu'],
      });
      const created = await ownerCluster.group.createGroup({ name: 'proj-mesh' });
      const workerKeys = generateNodeKeyBundle();
      const admission = await ownerCluster.group.admitMember({
        joinKey: created.joinKey,
        candidateNodeId: 'worker-proj-node',
        candidateLabel: 'Multi-Project Worker',
        candidateVersion: '4.4.0',
        candidatePublicKeys: {
          identityPublicPem: workerKeys.identityPublicPem,
          agreementPublicPem: workerKeys.agreementPublicPem,
        },
      });
      expect(admission.ok).toBe(true);
      if (!admission.ok) throw new Error(admission.reason);
      expect(workerCluster.group.joinFromAdmissionBundle({ nodeKeys: workerKeys, bundle: admission.bundle }).ok).toBe(true);

      const capturedClaims: JobClaimFrame[] = [];
      const unsubClaimSpy = workerCluster.group.onEnvelope((env) => {
        if (env.kind === 'job.claim' && env.payload && typeof env.payload === 'object') {
          capturedClaims.push(env.payload as JobClaimFrame);
        }
      });
      const awaited = () => Promise.withResolvers<JobResultFrame>();
      const results = new Map<string, ReturnType<typeof awaited>>();
      const resultOf = (jobId: string): ReturnType<typeof awaited> => {
        const result = results.get(jobId) ?? awaited();
        results.set(jobId, result);
        return result;
      };
      const unsubResultSpy = ownerCluster.group.onEnvelope((env) => {
        if (env.kind !== 'job.result') return;
        const result = env.payload as JobResultFrame;
        resultOf(result.jobId).resolve(result);
      });

      const ownerBridges = createDaemonClusterBridges(() => makePort(ownerDaemon, ownerProj));
      const workerBridges = createDaemonClusterBridges(() => makePort(workerDaemon, workerProjBeta));
      ownerBridges.onClusterReady(ownerCluster);
      workerBridges.onClusterReady(workerCluster);

      try {
        // 1. The job names the project by the id it has over there, and carries the level, High not Medium
        ownerDaemon.sink.setSetting('autonomy.level', 'high');
        const spawned = await ownerBridges.trySpawnRemoteDelegatedSession({
          projectId: ownerProj.id,
          title: 'Owner Delegate Task',
          prompt: 'verify-project-identity',
          targetNodeId: 'worker-proj-node',
        });
        expect(spawned).toHaveProperty('sessionId');
        await waitForCondition(() => capturedClaims.some((c) => c.method === 'delegate.spawn'));
        const emittedClaim = capturedClaims.find((c) => c.method === 'delegate.spawn')!;
        const emittedParams = emittedClaim.params as Record<string, unknown> | undefined;
        expect(emittedParams?.['projectId']).toBe(workerProjAlpha.id);

        expect((await resultOf(emittedClaim.jobId).promise).ok).toBe(true);
        // The other project there was used last
        const workerAlphaSess = workerDaemon.sink.listSessions().find((s) => s.title === 'Owner Delegate Task');
        expect(workerAlphaSess?.projectId).toBe(workerProjAlpha.id);
        expect(narrowedOnWorker).toEqual([{ permissionMode: 'jev-decides', autonomyLevel: 'high' }]);

        // 2. A job of a machine with an earlier version, which sends the name it has itself, is not done in another project of that name
        sendMeshExecutionFrame(ownerCluster.group, {
          kind: 'job.claim',
          jobId: 'cjob_unmatched',
          sessionId: 'os_3',
          ownerNodeId: 'owner-proj-node',
          workerNodeId: 'worker-proj-node',
          fencingEpoch: 1,
          leaseTtlMs: 30_000,
          method: 'delegate.spawn',
          params: {
            projectId: 'proj_unknown',
            projectPath: '/unknown/beta',
            projectName: 'Project Beta',
            title: 'Should Fail Closed',
            prompt: 'unmatched-task',
          },
          issuedAt: Date.now(),
        }, 'worker-proj-node');
        expect(await resultOf('cjob_unmatched').promise).toMatchObject({ ok: false, error: expect.stringContaining('"Project Beta" (/unknown/beta) is not open there') });

        // 3. Neither an agent nor a schedule works in a project without Git that only has the same name
        const sessionsHere = ownerDaemon.sink.listSessions().length;
        await expect(ownerBridges.trySpawnRemoteDelegatedSession({
          projectId: ownerProjBeta.id, title: 'Should Not Start', prompt: 'beta', targetNodeId: 'worker-proj-node',
        })).rejects.toThrow(/Nothing was started/);
        const answers: unknown[] = [];
        const unsubAnswers = ownerCluster.group.onEnvelope((env) => { if (env.kind === 'project.answer') answers.push(env.payload); });
        const leads = spyOn(ownerCluster.group.roles, 'holder').mockReturnValue('worker-proj-node');
        expect(await ownerBridges.startOnLeader({ project: ownerProjBeta, title: 'Schedule: Nightly', prompt: 'nightly', signal: undefined })).toBeNull();
        expect(answers).toEqual([{ askId: expect.any(String) }]);
        // In the same place it is the same, unless one of the two has Git
        const there = realpathSync(betaThere);
        const placeThere = there.startsWith(`${realpathSync(homedir())}/`) ? { inHome: relative(realpathSync(homedir()), there) } : { path: there };
        for (const [sent, projectId] of [
          [{}, undefined], [placeThere, workerProjBeta.id], [{ ...placeThere, inRepository: '' }, undefined],
        ] as const) {
          expect(await workerDaemon.registry.invoke('project.findSame', { project: { name: ownerProjBeta.name, ...sent } })).toMatchObject({ ok: true, result: { projectId } });
        }
        expect(ownerDaemon.sink.listSessions()).toHaveLength(sessionsHere);
        expect(workerDaemon.sink.listSessions().map((s) => s.title).sort()).toEqual(['Owner Delegate Task', 'Recent Beta Session']);
        leads.mockRestore();
        unsubAnswers();
      } finally {
        unsubClaimSpy();
        unsubResultSpy();
        ownerBridges.dispose();
        workerBridges.dispose();
      }
    } finally {
      await workerCluster.dispose();
      await ownerCluster.dispose();
      await workerDaemon.stop();
      await ownerDaemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('spawnDelegatedSession enforces the depth limit (3) before any remote placement; a ninth agent waits until one of the 8 is done, and a person does not', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-delegate-caps-before-remote-'));
    const projDir = join(dir, 'repo');
    mkdirSync(projDir, { recursive: true });

    const releaseBlockers: Array<() => void> = [];
    const capabilities = {
      streaming: true,
      tools: false,
      steer: false,
      rollback: false,
      usageProbe: false,
    };
    const blockingDriver: AgentDriver = {
      id: 'native',
      displayName: 'Blocking Test Driver',
      capabilities,
      async probeStatus() {
        return { id: 'native', displayName: 'Blocking Test Driver', installed: true, authenticated: true, models: ['stub'], capabilities };
      },
      async startSession(opts) {
        return {
          driverId: 'native',
          sessionId: opts.sessionId,
          async sendTurn(prompt, callbacks, signal) {
            if (prompt.includes('HOLD_OPEN')) {
              await new Promise<void>((resolve) => {
                releaseBlockers.push(resolve);
                signal?.addEventListener('abort', () => resolve(), { once: true });
              });
            }
            const out = `done:${prompt}`;
            callbacks.onDelta(out);
            return { content: out, cancelled: false };
          },
          async interrupt() {},
          async stop() {},
        };
      },
    };

    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir: dir,
      writeDiscoveryFile: false,
      customDrivers: [blockingDriver],
      managedPolicy: null,
    });

    const callRpc = async <T = unknown>(
      method: string,
      params: Record<string, unknown>,
    ): Promise<{ ok: boolean; result?: T; error?: string; message?: string }> => {
      const res = await fetch(`${daemon.url}/api/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${daemon.token}` },
        body: JSON.stringify({ method, params }),
      });
      return (await res.json()) as { ok: boolean; result?: T; error?: string; message?: string };
    };

    try {
      const proj = daemon.engine.upsertProject({ name: 'Caps Repo', path: projDir });
      const rootSess = daemon.engine.createSession({ projectId: proj.id, title: 'Root Session' });

      // 1. Build a depth-3 chain: root (0) -> d1 (1) -> d2 (2) -> d3 (3)
      const d1 = await callRpc<{ sessionId: string }>('delegate.spawn', {
        projectId: proj.id,
        parentSessionId: rootSess.id,
        title: 'Depth 1',
        prompt: 'quick-1',
        worktree: false,
      });
      expect(d1.ok).toBe(true);
      const d2 = await callRpc<{ sessionId: string }>('delegate.spawn', {
        projectId: proj.id,
        parentSessionId: d1.result!.sessionId,
        title: 'Depth 2',
        prompt: 'quick-2',
        worktree: false,
      });
      expect(d2.ok).toBe(true);
      const d3 = await callRpc<{ sessionId: string }>('delegate.spawn', {
        projectId: proj.id,
        parentSessionId: d2.result!.sessionId,
        title: 'Depth 3',
        prompt: 'quick-3',
        worktree: false,
      });
      expect(d3.ok).toBe(true);

      // Attempting a depth-4 remote placement MUST fail with depth limit (3), NOT "mod-cluster is not enabled"!
      const d4Remote = await callRpc('delegate.spawn', {
        projectId: proj.id,
        parentSessionId: d3.result!.sessionId,
        title: 'Depth 4 Remote Bypass Attempt',
        prompt: 'should-fail-depth',
        targetNodeId: 'remote-gpu-worker',
      });
      expect(d4Remote.ok).toBe(false);
      expect(d4Remote.message ?? d4Remote.error ?? '').toMatch(/Delegation depth limit \(3\) reached/i);

      // 2. Saturate all 8 concurrent active subagent slots (wait for earlier quick turns to settle first)
      await waitForCondition(() => daemon.sink.listSessions().every((s) => s.status !== 'running'));
      for (let i = 0; i < 8; i += 1) {
        const spawned = await callRpc<{ sessionId: string }>('delegate.spawn', {
          projectId: proj.id,
          parentSessionId: rootSess.id,
          title: `Concurrent ${i + 1}`,
          prompt: `HOLD_OPEN_${i + 1}`,
          worktree: false,
        });
        expect(spawned.ok).toBe(true);
      }

      const ninth = await callRpc<{ sessionId: string }>('delegate.spawn', {
        projectId: proj.id,
        parentSessionId: rootSess.id,
        title: 'Ninth',
        prompt: 'quick-9',
        worktree: false,
      });
      const ninthReply = () => daemon.sink.listMessages(ninth.result!.sessionId).find((m) => m.role === 'assistant');
      daemon.engine.sendMessage(rootSess.id, 'from the person');
      await waitForCondition(() => daemon.sink.listMessages(rootSess.id).at(-1)?.deliveryState === 'sent');
      expect(ninthReply()?.deliveryState).toBe('streaming');
      expect(ninthReply()?.tools?.map(({ label, status }) => [label.split(':')[0], status])).toEqual([['Waits for a free place', 'running']]);
      releaseBlockers.shift()?.();
      await waitForCondition(() => ninthReply()?.deliveryState === 'sent');
      expect(ninthReply()?.tools?.map(({ status }) => status)).toEqual(['done']);
    } finally {
      for (const release of releaseBlockers) release();
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('workflow step timeout defaults to 600s and pauses completely while session is parked in waiting_approval (fake clock, zero sleeps)', async () => {
    interface FakeTimerEntry {
      readonly id: number;
      readonly fireAt: number;
      readonly fn: () => void;
      cleared: boolean;
    }
    let fakeNow = 1_000_000;
    let nextTimerId = 1;
    const timers = new Map<number, FakeTimerEntry>();
    const fakeClock: PausableTimerClock<number> = {
      now: () => fakeNow,
      setTimeout: (fn, ms) => {
        const id = nextTimerId++;
        timers.set(id, { id, fireAt: fakeNow + Math.max(0, ms), fn, cleared: false });
        return id;
      },
      clearTimeout: (handle) => {
        const entry = timers.get(handle);
        if (entry) {
          entry.cleared = true;
          timers.delete(handle);
        }
      },
    };
    const advanceClock = (deltaMs: number): void => {
      const target = fakeNow + deltaMs;
      while (true) {
        let next: FakeTimerEntry | undefined;
        for (const entry of timers.values()) {
          if (!entry.cleared && entry.fireAt <= target) {
            if (!next || entry.fireAt < next.fireAt) next = entry;
          }
        }
        if (!next) break;
        fakeNow = next.fireAt;
        timers.delete(next.id);
        next.fn();
      }
      fakeNow = target;
    };

    // 1. Direct pausable timer check
    let directFired = 0;
    const directTimer = createPausableStepTimeout(1_000, () => { directFired += 1; }, fakeClock);
    advanceClock(400);
    expect(directFired).toBe(0);
    expect(directTimer.getRemainingMs()).toBe(600);
    directTimer.pause();
    expect(directTimer.isPaused()).toBe(true);
    // Wait 10 hours paused — MUST NOT fire!
    advanceClock(36_000_000);
    expect(directFired).toBe(0);
    expect(directTimer.getRemainingMs()).toBe(600);
    directTimer.resume();
    expect(directTimer.isPaused()).toBe(false);
    advanceClock(599);
    expect(directFired).toBe(0);
    advanceClock(1);
    expect(directFired).toBe(1);
    directTimer.cancel();

    // 2. Full EventSink-driven approval pause/resume including concurrent approvals
    const dir = mkdtempSync(join(tmpdir(), 'gv-wf-step-timeout-'));
    const projDir = join(dir, 'repo');
    mkdirSync(projDir, { recursive: true });
    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir: dir,
      writeDiscoveryFile: false,
      customDrivers: [createStubDriver()],
      managedPolicy: null,
    });
    try {
      const proj = daemon.engine.upsertProject({ name: 'Timeout Repo', path: projDir });
      const sess = daemon.engine.createSession({ projectId: proj.id, title: 'Workflow Step Approval Test' });

      let timedOut = 0;
      const watcher = createApprovalAwareStepTimeout({
        waits: new SessionWaits(daemon.sink),
        sessionId: sess.id,
        timeoutMs: 1_000,
        clock: fakeClock,
        onTimeout: () => { timedOut += 1; },
      });

      // Run 300 ms of active execution -> 700 ms left
      advanceClock(300);
      expect(timedOut).toBe(0);
      expect(watcher.getRemainingMs()).toBe(700);

      // Two concurrent approvals requested -> timer pauses immediately
      daemon.sink.commit([
        {
          sessionId: sess.id,
          event: {
            type: 'approval.requested',
            approval: {
              id: 'apr_wf_1',
              sessionId: sess.id,
              turnId: 'turn_wf_1',
              callId: 'call_wf_1',
              toolName: 'exec',
              riskClass: 'exec',
              summary: 'First approval',
              status: 'pending',
              createdAt: fakeNow,
            },
          },
        },
        {
          sessionId: sess.id,
          event: {
            type: 'approval.requested',
            approval: {
              id: 'apr_wf_2',
              sessionId: sess.id,
              turnId: 'turn_wf_1',
              callId: 'call_wf_2',
              toolName: 'write_file',
              riskClass: 'write',
              summary: 'Second approval',
              status: 'pending',
              createdAt: fakeNow,
            },
          },
        },
      ]);
      expect(watcher.isPaused()).toBe(true);

      // Human takes 20 minutes to respond to first approval -> STILL paused, ZERO budget consumed!
      advanceClock(1_200_000);
      expect(timedOut).toBe(0);
      expect(watcher.getRemainingMs()).toBe(700);

      // First approval resolves, second is still pending -> MUST remain paused!
      daemon.sink.commit([{
        sessionId: sess.id,
        event: {
          type: 'approval.resolved',
          approval: {
            id: 'apr_wf_1',
            sessionId: sess.id,
            turnId: 'turn_wf_1',
            callId: 'call_wf_1',
            toolName: 'exec',
            riskClass: 'exec',
            summary: 'First approval',
            status: 'approved',
            createdAt: fakeNow,
            resolvedAt: fakeNow,
          },
        },
      }]);
      expect(watcher.isPaused()).toBe(true);
      advanceClock(600_000);
      expect(timedOut).toBe(0);
      expect(watcher.getRemainingMs()).toBe(700);

      // Second approval resolves -> timer resumes with full 700 ms remaining!
      daemon.sink.commit([{
        sessionId: sess.id,
        event: {
          type: 'approval.resolved',
          approval: {
            id: 'apr_wf_2',
            sessionId: sess.id,
            turnId: 'turn_wf_1',
            callId: 'call_wf_2',
            toolName: 'write_file',
            riskClass: 'write',
            summary: 'Second approval',
            status: 'approved',
            createdAt: fakeNow,
            resolvedAt: fakeNow,
          },
        },
      }]);
      expect(watcher.isPaused()).toBe(false);
      advanceClock(699);
      expect(timedOut).toBe(0);
      advanceClock(1);
      expect(timedOut).toBe(1);
      watcher.cancel();
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
