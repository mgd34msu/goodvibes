import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentDriver } from '@goodvibes/driver-core';
import {
  ClusterJobLeaseManager,
  ClusterService,
  FakeClusterClock,
  MemoryClusterMesh,
  MemoryReplicationBridge,
  SessionReplicationManager,
  assertNoRawSecretInReplica,
  classifyConfigPath,
  computeEffectiveSessionPermissionMode,
  createEphemeralClusterSecretStore,
  emptyExposureState,
  emptyTaintState,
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

async function waitForCondition(predicate: () => boolean, maxTicks = 500): Promise<void> {
  for (let i = 0; i < maxTicks; i += 1) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error('Timed out waiting for condition');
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
        candidateVersion: '4.2.3',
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
      const daemonPort: ClusterBridgeDaemonPort = {
        sink: daemon.sink,
        engine: daemon.engine,
        policy: daemon.engine.policy,
        exposure: workerExposure,
        registry: daemon.registry,
        fleet: daemon.fleet,
        secrets: daemon.secrets,
        managedPolicy: null,
        clockNow: () => Date.now(),
        secretValuesProvider: () => [],
        assertDriverAllowedByManagedPolicy: () => {},
        resolveTargetProject: () => proj,
        markPeerExposed: () => {},
        narrowSessionCeiling: () => {},
        releaseDelegatedChild: () => {},
        markDelegatedChild: () => {},
        isPeerExposed: () => false,
        isTriggerOrigin: () => false,
        markTriggerOrigin: () => {},
        delegationDepth: new Map<string, number>(),
        live: {
          daemonStopped: false,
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
              emptyExposureState,
              emptyTaintState,
              getWorkerAuthToken,
              MemoryReplicationBridge,
              sendMeshExecutionFrame,
              SessionReplicationManager,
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
            title: 'Remote Analysis',
            prompt: 'analyze-cluster-task',
            driverId: 'native',
            permissionCeiling: 'plan',
          },
          permissionCeiling: 'plan',
          issuedAt: Date.now(),
        };
        sendMeshExecutionFrame(ownerCluster.group, delegateClaim, 'worker-node-1');

        await waitForCondition(() => receivedResults.some((r) => r.jobId === 'cjob_test_1'));
        const delegateResult = receivedResults.find((r) => r.jobId === 'cjob_test_1')!;
        expect(delegateResult.ok).toBe(true);
        expect(delegateResult.fencingEpoch).toBe(1);
        expect((delegateResult.result as { output?: string })?.output).toContain('worker-executed:analyze-cluster-task');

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

  test('fails fast outside a mesh group, refreshes liveness on heartbeats/mesh traffic, and cleans up delegated sessions on peer disconnect or heartbeat timeout', async () => {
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
      sink: daemon.sink,
      engine: daemon.engine,
      policy: daemon.engine.policy,
      exposure: new ExposureTracker(),
      registry: daemon.registry,
      fleet: daemon.fleet,
      secrets: daemon.secrets,
      managedPolicy: null,
      clockNow: () => clock.now(),
      secretValuesProvider: () => [],
      assertDriverAllowedByManagedPolicy: () => {},
      resolveTargetProject: () => proj,
      markPeerExposed: () => {},
      narrowSessionCeiling: () => {},
      releaseDelegatedChild: (sid) => { releasedChildren.push(sid); },
      markDelegatedChild: (sid) => { markedChildren.push(sid); },
      isPeerExposed: () => false,
      isTriggerOrigin: () => false,
      markTriggerOrigin: () => {},
      delegationDepth: new Map<string, number>(),
      live: {
        daemonStopped: false,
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
            emptyExposureState,
            emptyTaintState,
            getWorkerAuthToken,
            MemoryReplicationBridge,
            sendMeshExecutionFrame,
            SessionReplicationManager,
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
      ).rejects.toThrow(/not in an active cluster mesh group/i);
      expect(daemon.sink.listSessions().length).toBe(sessionsBefore);
      expect(markedChildren.length).toBe(0);

      // With fallbackLocal: true, returns null cleanly
      const fallbackRes = await bridges.trySpawnRemoteDelegatedSession({
        projectId: proj.id,
        title: 'Fallback Local',
        prompt: 'fallback',
        placement: { requiredCapabilities: ['gpu'], fallbackLocal: true },
      });
      expect(fallbackRes).toBeNull();

      // 2. Pair owner & worker into an active mesh group
      const created = await ownerCluster.group.createGroup({ name: 'life-mesh' });
      const workerKeys = generateNodeKeyBundle();
      const admission = await ownerCluster.group.admitMember({
        joinKey: created.joinKey,
        candidateNodeId: 'worker-node-life',
        candidateLabel: 'GPU Worker',
        candidateVersion: '4.2.3',
        candidatePublicKeys: {
          identityPublicPem: workerKeys.identityPublicPem,
          agreementPublicPem: workerKeys.agreementPublicPem,
        },
      });
      expect(admission.ok).toBe(true);
      if (!admission.ok) throw new Error(admission.reason);
      expect(workerCluster.group.joinFromAdmissionBundle({ nodeKeys: workerKeys, bundle: admission.bundle }).ok).toBe(true);

      // 3. Partition network & advance clock past 60s -> worker becomes stale; heal & emit mesh heartbeat -> owner refreshes liveness!
      mesh.setPartition('owner-node-life', 'worker-node-life', true);
      clock.advance(75_000);
      expect(ownerCluster.coordinator.listNodes().find((n) => n.id === 'worker-node-life')?.online).toBe(false);

      mesh.setPartition('owner-node-life', 'worker-node-life', false);
      expect(workerCluster.emitHeartbeatNow()).toBe(true);
      const refreshed = ownerCluster.coordinator.listNodes().find((n) => n.id === 'worker-node-life');
      expect(refreshed?.online).toBe(true);
      expect(refreshed?.lastHeartbeatAt).toBe(clock.now());

      // 4. Spawn remote delegated child session -> mesh peer disconnect cleans up session & frees subagent slot!
      const spawned1 = await bridges.trySpawnRemoteDelegatedSession({
        projectId: proj.id,
        title: 'Remote Task 1',
        prompt: 'run task 1',
        targetNodeId: 'worker-node-life',
      });
      expect(spawned1).not.toBeNull();
      const child1Id = spawned1!.sessionId;
      expect(daemon.sink.getSession(child1Id)?.status).toBe('running');
      expect(markedChildren).toContain(child1Id);

      triggerPeerDisconnect('worker-node-life');

      expect(daemon.sink.getSession(child1Id)?.status).toBe('idle');
      expect(daemon.sink.getSession(child1Id)?.activeTurnId).toBeNull();
      expect(releasedChildren).toContain(child1Id);
      expect(daemon.fleet.getProcessNode(`sub_${child1Id}`)?.status).toBe('error');
      const child1Msgs = daemon.sink.listMessages(child1Id);
      expect(child1Msgs.some((m) => m.role === 'assistant' && m.content.includes('disconnected'))).toBe(true);

      // 5. Spawn second remote delegated session -> partition & advance clock past heartbeat/lease timeout -> reconcileStaleWorkers cleans up!
      expect(workerCluster.emitHeartbeatNow()).toBe(true);
      const spawned2 = await bridges.trySpawnRemoteDelegatedSession({
        projectId: proj.id,
        title: 'Remote Task 2',
        prompt: 'run task 2',
        targetNodeId: 'worker-node-life',
      });
      expect(spawned2).not.toBeNull();
      const child2Id = spawned2!.sessionId;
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
