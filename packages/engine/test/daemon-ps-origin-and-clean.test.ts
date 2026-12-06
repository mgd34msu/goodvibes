import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CALL_CLIENT_HOST_HEADER,
  CALL_CLIENT_PID_HEADER,
  CALL_CLIENT_PROGRAM_HEADER,
  CALL_CLIENT_STARTED_AT_HEADER,
  readClientOriginHeaders,
} from '../daemon-api/src/client-origin-headers.js';
import { bindProgramProcess, bindProgramRegistration, readCallContext } from '../daemon-api/src/control-routes.js';
import { withRecordReach } from '../daemon-api/src/pagination.js';
import { createDaemonRuntimeSessionRouteHandlers } from '../daemon-api/src/runtime-session-routes.js';
import type { DaemonRuntimeRouteContext } from '../daemon-api/src/runtime-route-types.js';
import {
  CURRENT_CONTRACT_SCHEMA_VERSION,
  type Contract,
} from '../platform/src/platform/contract/types.js';
import {
  deserializeContract,
  serializeContract,
} from '../platform/src/platform/contract/store-serialization.js';
import { GatewayMethodCatalog } from '../platform/src/platform/control-plane/method-catalog.js';
import {
  currentInvocationClientOrigin,
  evaluateOriginAlive,
  isValidProcessOrigin,
  resolveClientOriginFromInvocation,
  withInvocationClientOrigin,
} from '../platform/src/platform/control-plane/origin-liveness.js';
import {
  createFleetSnapshotHandler,
  registerFleetGatewayMethods,
} from '../platform/src/platform/control-plane/routes/fleet.js';
import { registerFleetControlGatewayMethods } from '../platform/src/platform/control-plane/routes/fleet-control.js';
import {
  createFleetCleanHandler,
  type FleetCleanRegistry,
  type FleetCleanResult,
} from '../platform/src/platform/control-plane/routes/fleet-clean.js';
import {
  createHostedSessionCreateHandler,
  createHostedSessionListHandler,
  createHostedSessionShareHandler,
  createHostedSessionUnshareHandler,
  type HostedSessionVerbService,
} from '../platform/src/platform/control-plane/routes/hosted-sessions.js';
import { registerNativeWorkExecutionGatewayMethods } from '../platform/src/platform/control-plane/routes/native-work-execution.js';
import {
  registerWorkGatewayMethods,
  type WorkItemView,
} from '../platform/src/platform/control-plane/routes/work.js';
import { buildRouterRouteFamilies } from '../platform/src/platform/daemon/http/router-route-families.js';
import type { RouterAdmission } from '../platform/src/platform/daemon/http/router-admission.js';
import type { DaemonHttpRouterContext } from '../platform/src/platform/daemon/http/router-types.js';
import { bindLocalOrigin } from '../platform/src/platform/daemon/client-address.js';
import { DaemonControlPlaneHelper } from '../platform/src/platform/daemon/control-plane.js';
import { ControlPlaneGateway } from '../platform/src/platform/control-plane/gateway.js';
import { ControlPlaneWebSocketHelper } from '../platform/src/platform/daemon/control-plane-ws.js';
import type { ControlPlaneWebSocketData, DaemonControlPlaneContext } from '../platform/src/platform/daemon/control-plane-types.js';
import type { RequestPrincipal } from '../platform/src/platform/daemon/http-policy.js';
import { createHostedContractWorkAdapter } from '../platform/src/platform/hosted-sessions/contract-work-adapter.js';
import { deliverSession } from '../platform/src/platform/hosted-sessions/manager-turns.js';
import type { HostedSessionManagerState } from '../platform/src/platform/hosted-sessions/manager-types.js';
import {
  CURRENT_HOSTED_SESSION_VERSION,
  HostedSessionStore,
  describeInvalidPersistedHostedSession,
} from '../platform/src/platform/hosted-sessions/store.js';
import type { CreateHostedSessionInput, HostedSessionRecord } from '../platform/src/platform/hosted-sessions/types.js';
import { emptyWorkItemUsage } from '../platform/src/platform/orchestration/types.js';
import { createEventEnvelope, RuntimeEventBus } from '../platform/src/platform/runtime/events/index.js';
import { adaptContractGroup } from '../platform/src/platform/runtime/fleet/adapters/contract.js';
import {
  createProcessRegistry,
  type FleetDaemonInfo,
  type ProcessNode,
  type ProcessOrigin,
} from '../platform/src/platform/runtime/fleet/index.js';
import type { AgentRecord } from '../platform/src/platform/tools/agent/record.js';
import type { ScheduleEntry } from '../platform/src/platform/tools/workflow/index.js';
import type { TriggerRecord } from '../platform/src/platform/triggers/types.js';
import { processIdentity } from '../platform/src/platform/utils/process-identity.js';
import type { WorkLedgerReadClient } from '../platform/src/platform/workflow/work-ledger/index.js';

function findNonexistentPid(): number {
  for (let candidate = 4_194_300; candidate > 100_000; candidate -= 1) {
    if (process.platform === 'linux') {
      if (processIdentity(candidate) === undefined) return candidate;
    } else {
      try {
        process.kill(candidate, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException | null)?.code === 'ESRCH') return candidate;
      }
    }
  }
  return 4_194_300;
}

function makeContract(overrides: Partial<Contract> = {}): Contract {
  return {
    id: 'ctr-12345678',
    schemaVersion: CURRENT_CONTRACT_SCHEMA_VERSION,
    sessionId: 'sess-1',
    origin: 'external',
    ask: 'Verify daemon provenance and orphan cleanup',
    ownerAgentId: 'agent-owner-1',
    projectRoot: '/tmp/gv-alpha',
    isolation: 'shared',
    goal: 'Verify daemon provenance and orphan cleanup',
    criteria: [
      {
        id: 'c1',
        text: 'Preserve origin provenance',
        origin: 'stated',
        quote: 'Preserve origin provenance',
        serves: [],
        disposition: 'judged',
        status: 'unread',
        readings: [],
      },
    ],
    groups: [],
    units: [],
    status: 'running',
    checks: [],
    fixRounds: 0,
    escalations: [],
    decisions: [],
    usage: emptyWorkItemUsage(),
    judgmentUsage: { calls: 0, inputTokens: 0, outputTokens: 0 },
    plannerAgentIds: [],
    createdAt: 1_000,
    ...overrides,
  };
}

function makeAgentRecord(overrides: Partial<AgentRecord> = {}): AgentRecord {
  return {
    id: 'agent-1',
    task: 'Inspect repository',
    template: 'general',
    tools: ['read', 'find'],
    status: 'running',
    startedAt: 1_000,
    toolCallCount: 0,
    orchestrationDepth: 0,
    executionProtocol: 'direct',
    reviewMode: 'none',
    communicationLane: 'direct',
    ...overrides,
  };
}

function invokeOwner(catalog: GatewayMethodCatalog, method: string, body: Record<string, unknown> = {}) {
  const nativeSnapshot = {
    kind: 'local' as const,
    tokenId: 'tok-local',
    principalId: 'local-owner',
    authorityId: 'local-owner',
    authorityRevision: 'tok-local',
    scopes: ['read:work-ledger', 'read:fleet', 'read:fleet-content', 'write:fleet'],
  };
  return catalog.invoke(method, {
    query: {},
    body,
    isAuthorized: () => true,
    nativeExecutionAuthority: {
      current: () => nativeSnapshot,
      withCurrent: async (_expected, callback) => callback(() => nativeSnapshot),
    },
    context: {
      principalId: 'local-owner',
      principalKind: 'user',
      credentialKind: 'local',
      actor: { class: 'owner', id: 'local-owner', scopes: 'all', via: 'local' },
      admin: true,
      scopes: ['read:work-ledger', 'read:fleet', 'read:fleet-content', 'write:fleet'],
      transport: 'loopback',
      clientKind: 'tui',
    },
  });
}

describe('daemon origin provenance, live liveness, and fleet.clean', () => {
  test('readClientOriginHeaders sanitizes headers and resolveClientOriginFromInvocation prefers kernel-verified call.process over spoofed header PID', () => {
    const validReq = new Request('http://127.0.0.1/api/control-plane/methods/fleet.snapshot/invoke', {
      headers: {
        [CALL_CLIENT_PROGRAM_HEADER]: 'goodvibes-tui',
        [CALL_CLIENT_PID_HEADER]: '4242',
        [CALL_CLIENT_HOST_HEADER]: 'workstation.local',
        [CALL_CLIENT_STARTED_AT_HEADER]: '1700000000000',
      },
    });
    expect(readClientOriginHeaders(validReq)).toEqual({
      program: 'goodvibes-tui',
      pid: 4242,
      host: 'workstation.local',
      startedAt: 1_700_000_000_000,
    });

    // Rejects NUL bytes, overflow length, negative/zero/non-integer PIDs, and unsafe characters.
    const invalidReq = new Request('http://127.0.0.1/api/control-plane/methods/fleet.snapshot/invoke', {
      headers: {
        [CALL_CLIENT_PROGRAM_HEADER]: 'bad%00program',
        [CALL_CLIENT_PID_HEADER]: '-99',
        [CALL_CLIENT_HOST_HEADER]: 'a'.repeat(300),
        [CALL_CLIENT_STARTED_AT_HEADER]: 'not-a-number',
      },
    });
    expect(readClientOriginHeaders(invalidReq)).toBeUndefined();

    const unsafeCharsReq = new Request('http://127.0.0.1/api/control-plane/methods/fleet.snapshot/invoke', {
      headers: {
        [CALL_CLIENT_PROGRAM_HEADER]: 'goodvibes;rm -rf /',
        [CALL_CLIENT_PID_HEADER]: '0',
        [CALL_CLIENT_HOST_HEADER]: 'host with spaces',
      },
    });
    expect(readClientOriginHeaders(unsafeCharsReq)).toBeUndefined();

    // readCallContext binds both kernel-verified process identity and sanitized clientOrigin headers.
    const spoofedReq = new Request('http://127.0.0.1/api/control-plane/methods/contracts.start/invoke', {
      headers: {
        [CALL_CLIENT_PROGRAM_HEADER]: 'goodvibes',
        [CALL_CLIENT_PID_HEADER]: '99999',
        [CALL_CLIENT_HOST_HEADER]: 'spoofed-remote.example',
        [CALL_CLIENT_STARTED_AT_HEADER]: '1700000000123',
      },
    });
    bindProgramRegistration(spoofedReq, 'tui-reg');
    bindProgramProcess(spoofedReq, `${process.pid}:123456`);
    const call = readCallContext(spoofedReq);
    expect(call?.process).toBe(`${process.pid}:123456`);
    expect(call?.clientOrigin?.pid).toBe(99999);

    const resolved = resolveClientOriginFromInvocation(
      {
        context: {
          principalId: 'device-phone-1',
          credentialKind: 'device-token',
          clientKind: 'web',
          call,
        },
      },
      { projectRoot: '/tmp/gv-project' },
    );
    // Kernel-verified PID, processIdentity, and local hostname MUST win over spoofed header PID/host.
    expect(resolved.pid).toBe(process.pid);
    expect(resolved.processIdentity).toBe(`${process.pid}:123456`);
    expect(resolved.host).toBe(hostname());
    expect(resolved.program).toBe('goodvibes');
    expect(resolved.device).toBe('device-phone-1');
    expect(resolved.principal).toBe('device-phone-1');
    expect(resolved.projectRoot).toBe('/tmp/gv-project');

    // Fallback program inference when no x-goodvibes-client-program header is sent.
    const fallbackOrigin = resolveClientOriginFromInvocation({
      context: { clientKind: 'web', principalId: 'owner' },
    });
    expect(fallbackOrigin.program).toBe('webui');
  });

  test('evaluateOriginAlive checks same-host live PID, dead PID, PID-reuse mismatch, and remote host', () => {
    const localHost = hostname();
    const deadPid = findNonexistentPid();
    const cache = new Map<string, boolean | undefined>();

    // Current process on local host is alive.
    const selfIdentity = processIdentity(process.pid);
    expect(
      evaluateOriginAlive(
        {
          host: localHost,
          pid: process.pid,
          ...(selfIdentity ? { processIdentity: selfIdentity } : {}),
        },
        localHost,
        cache,
      ),
    ).toBe(true);

    // Dead/nonexistent PID on local host is dead.
    expect(
      evaluateOriginAlive({ host: localHost, pid: deadPid }, localHost, cache),
    ).toBe(false);

    // PID-reuse defense on Linux: same live PID with wrong kernel start ticks MUST evaluate false.
    if (process.platform === 'linux' && selfIdentity) {
      const actualTicks = selfIdentity.split(':')[1] ?? '0';
      const wrongTicks = actualTicks === '1' ? '2' : '1';
      expect(
        evaluateOriginAlive(
          { host: localHost, pid: process.pid, processIdentity: `${process.pid}:${wrongTicks}` },
          localHost,
          cache,
        ),
      ).toBe(false);
    }

    // Remote host always evaluates to undefined (never guessed locally).
    expect(
      evaluateOriginAlive({ host: 'other-machine.local', pid: deadPid }, localHost, cache),
    ).toBeUndefined();
  });

  test('fleet.snapshot returns daemon info and evaluates live origin.alive + projectRoot on nodes', async () => {
    const localHost = hostname();
    const deadPid = findNonexistentPid();
    const now = 50_000;
    const runtimeBus = new RuntimeEventBus();
    const liveAgent = makeAgentRecord({
      id: 'agent-live-origin',
      workingDirectory: '/tmp/gv-live',
      clientOrigin: {
        host: localHost,
        program: 'goodvibes',
        pid: process.pid,
        projectRoot: '/tmp/gv-live',
      },
    });
    const deadOriginAgent = makeAgentRecord({
      id: 'agent-dead-origin',
      workingDirectory: '/tmp/gv-dead',
      clientOrigin: {
        host: localHost,
        program: 'goodvibes-agent',
        pid: deadPid,
        projectRoot: '/tmp/gv-dead',
      },
    });
    const nativeAgent = makeAgentRecord({
      id: 'agent-native-project',
      // No workingDirectory on the record itself; projectRoot comes from NativeFleetSource.
    });

    const registry = createProcessRegistry({
      agentManager: {
        list: () => [liveAgent, deadOriginAgent],
        cancel: () => false,
      },
      processManager: { list: () => [], stop: () => false, getStatus: () => undefined },
      watcherRegistry: { list: () => [], stopWatcher: () => null },
      workflow: {
        workflowManager: { list: () => [], cancel: () => false },
        hookActions: { list: () => [], remove: () => false, disable: () => false, enable: () => false },
        scheduleManager: { list: () => [], remove: () => false, disable: () => false, enable: () => false },
      },
      runtimeBus,
      now: () => now,
      timers: { setInterval: () => 1, clearInterval: () => {} },
    });
    registry.attachNativeFleetSource?.({
      id: 'proj-native',
      projectRoot: '/tmp/gv-native-root',
      agentManager: {
        list: () => [nativeAgent],
        cancel: () => false,
      },
    });

    const daemon: FleetDaemonInfo = {
      host: localHost,
      pid: process.pid,
      version: '3.9.3',
      startedAt: 10_000,
    };
    const handler = createFleetSnapshotHandler(registry, () => daemon);
    const snapshot = (await handler({
      query: {},
      body: {},
      context: { principalId: 'local-owner', admin: true },
    })) as {
      readonly daemon?: FleetDaemonInfo;
      readonly nodes: readonly ProcessNode[];
    };

    expect(snapshot.daemon).toEqual(daemon);
    const byId = new Map(snapshot.nodes.map((node) => [node.id, node]));
    expect(byId.get('agent-live-origin')?.origin?.alive).toBe(true);
    expect(byId.get('agent-live-origin')?.projectRoot).toBe('/tmp/gv-live');
    expect(byId.get('agent-dead-origin')?.origin?.alive).toBe(false);
    expect(byId.get('agent-dead-origin')?.projectRoot).toBe('/tmp/gv-dead');
    expect(byId.get('agent-native-project')?.projectRoot).toBe('/tmp/gv-native-root');

    registry.dispose();
  });

  test('fleet.clean safely classifies, filters, deduplicates ancestors, protects detached/approval nodes, and stops matched roots', async () => {
    const localHost = hostname();
    const deadPid = findNonexistentPid();
    let currentNow = 600_000;
    const runtimeBus = new RuntimeEventBus();

    const orphanOrigin: ProcessOrigin = {
      host: localHost,
      program: 'goodvibes',
      pid: deadPid,
      projectRoot: '/tmp/proj-alpha',
    };
    const detachedOrigin: ProcessOrigin = {
      host: localHost,
      program: 'goodvibes',
      pid: deadPid,
      projectRoot: '/tmp/proj-alpha',
      detached: true,
    };
    const liveOrigin: ProcessOrigin = {
      host: localHost,
      program: 'goodvibes',
      pid: process.pid,
      projectRoot: '/tmp/proj-beta',
    };

    const orphanContract = makeContract({
      id: 'ctr-11111111',
      projectRoot: '/tmp/proj-alpha',
      ownerAgentId: 'agent-ctr-owner',
      clientOrigin: orphanOrigin,
      status: 'running',
      createdAt: 590_000,
      groups: [
        {
          id: 'g1',
          title: 'Group 1',
          goal: 'Run step',
          kind: 'work',
          dependsOn: [],
          criteria: [],
          unitIds: ['u1'],
          status: 'running',
          checks: [],
          fixRounds: 0,
          usage: emptyWorkItemUsage(),
        },
      ],
      units: [
        {
          id: 'u1',
          groupId: 'g1',
          title: 'Step 1',
          goal: 'Run step 1',
          brief: 'Run step 1',
          role: 'implement',
          dependsOn: [],
          files: [],
          attempts: 1,
          criteria: [],
          status: 'running',
          agentIds: ['agent-ctr-worker'],
          activeAgentId: 'agent-ctr-worker',
          checks: [],
          nudges: [],
          fixRounds: 0,
          freshAgents: 0,
          transportRetries: 0,
          touchedPaths: [],
          usage: emptyWorkItemUsage(),
        },
      ],
    });

    const agents: AgentRecord[] = [
      // Orphan contract's owner & worker (should be deduplicated under contract:ctr-11111111!).
      makeAgentRecord({
        id: 'agent-ctr-owner',
        contractId: orphanContract.id,
        contractRole: 'owner',
        workingDirectory: '/tmp/proj-alpha',
        clientOrigin: orphanOrigin,
        startedAt: 590_000,
      }),
      makeAgentRecord({
        id: 'agent-ctr-worker',
        contractId: orphanContract.id,
        contractRole: 'unit',
        contractUnitId: 'u1',
        workingDirectory: '/tmp/proj-alpha',
        clientOrigin: orphanOrigin,
        startedAt: 590_000,
      }),
      // Hung/stalled agent in /tmp/proj-beta (started long ago with no activity -> stalled).
      makeAgentRecord({
        id: 'agent-hung',
        workingDirectory: '/tmp/proj-beta',
        clientOrigin: liveOrigin,
        startedAt: 1_000,
      }),
      // Awaiting approval agent (started long ago, MUST NEVER be cleaned as hung!).
      makeAgentRecord({
        id: 'agent-approval',
        workingDirectory: '/tmp/proj-beta',
        clientOrigin: liveOrigin,
        startedAt: 1_000,
      }),
      // Explicitly detached agent with dead PID (protected unless includeDetached: true).
      makeAgentRecord({
        id: 'agent-detached',
        workingDirectory: '/tmp/proj-alpha',
        clientOrigin: detachedOrigin,
        startedAt: 590_000,
      }),
      // Agent belonging to a survive-policy hosted session with dead PID (protected unless includeDetached: true).
      makeAgentRecord({
        id: 'agent-survive-session',
        sessionId: 'sess-survive-1',
        workingDirectory: '/tmp/proj-alpha',
        clientOrigin: orphanOrigin,
        startedAt: 590_000,
      }),
    ];

    const schedules: ScheduleEntry[] = [
      {
        name: 'nightly-check',
        interval: '1h',
        command: 'echo ok',
        enabled: true,
        running: false,
        lastRun: 1_000,
      },
    ];
    const triggers: TriggerRecord[] = [
      {
        definition: {
          id: 'trig-1',
          label: 'watch ci',
          workingDirectory: '/tmp/proj-alpha',
          createdAt: 1_000,
          spec: { kind: 'condition', command: 'true', intervalMs: 60_000 },
          action: { kind: 'notify', message: 'ok' },
        },
        state: 'idle',
        firedCount: 0,
        strikes: 0,
        droppedLines: 0,
        updatedAt: 1_000,
      } as unknown as TriggerRecord,
    ];

    let contractCancelled = false;
    const cancelledAgents = new Set<string>();

    const registry = createProcessRegistry({
      agentManager: {
        list: () => agents,
        cancel: (id, kind) => {
          const record = agents.find((entry) => entry.id === id);
          if (!record || record.status !== 'running') return false;
          record.status = 'cancelled';
          record.terminationKind = kind ?? 'kill';
          record.completedAt = currentNow;
          cancelledAgents.add(id);
          return true;
        },
      },
      contractRunner: {
        list: () => [
          {
            ...orphanContract,
            status: contractCancelled ? 'cancelled' : orphanContract.status,
          },
        ],
        cancel: (id) => {
          if (id !== orphanContract.id || contractCancelled) return false;
          contractCancelled = true;
          return true;
        },
      },
      processManager: { list: () => [], stop: () => false, getStatus: () => undefined },
      watcherRegistry: { list: () => [], stopWatcher: () => null },
      workflow: {
        workflowManager: { list: () => [], cancel: () => false },
        hookActions: { list: () => [], remove: () => false, disable: () => false, enable: () => false },
        scheduleManager: { list: () => schedules, remove: () => false, disable: () => false, enable: () => false },
      },
      triggerSupervisor: { list: () => triggers, cancel: () => null, reset: () => null },
      approvalBroker: {
        listApprovals: () => [
          {
            id: 'apr-1',
            status: 'pending',
            metadata: { agentId: 'agent-approval' },
          } as unknown as ReturnType<NonNullable<Parameters<typeof createProcessRegistry>[0]['approvalBroker']>['listApprovals']>[number],
        ],
      },
      sessionBroker: {
        listSessions: () => [
          {
            id: 'sess-survive-1',
            activeAgentId: 'agent-survive-session',
          } as unknown as ReturnType<NonNullable<Parameters<typeof createProcessRegistry>[0]['sessionBroker']>['listSessions']>[number],
        ],
      },
      runtimeBus,
      now: () => currentNow,
      timers: { setInterval: () => 1, clearInterval: () => {} },
    });

    const catalog = new GatewayMethodCatalog();
    const daemon: FleetDaemonInfo = {
      host: localHost,
      pid: process.pid,
      version: '3.9.3',
      startedAt: 1_000,
    };
    registerFleetGatewayMethods(catalog, registry, undefined, undefined, () => daemon);
    registerFleetControlGatewayMethods(catalog, registry, {
      daemonInfo: () => daemon,
      isDetachedSurviveSession: (sessionId) => sessionId === 'sess-survive-1',
    });

    // 1) Dry-run default (orphaned + hung): finds deduplicated contract root + hung agent ONLY.
    const dryAll = (await invokeOwner(catalog, 'fleet.clean', { dryRun: true })) as FleetCleanResult;
    expect(dryAll.dryRun).toBe(true);
    expect(dryAll.daemonHost).toBe(localHost);
    expect(dryAll.inspected).toBeGreaterThan(0);
    // Cascade-covered descendants of matched orphan contract are NOT miscounted as skipped:
    // only the 5 protected nodes (agent-approval, agent-detached, agent-survive-session, schedule, trigger) are skipped.
    expect(dryAll.skipped).toBe(5);
    expect(dryAll.skipped).toBeLessThan(dryAll.inspected - dryAll.matched.length);
    expect(dryAll.stopped).toBe(0);
    expect(dryAll.affected).toEqual([]);
    expect(dryAll.daemon).toEqual(daemon);
    const dryIds = dryAll.matched.map((item) => item.id).sort();
    expect(dryIds).toEqual(['agent-hung', `contract:${orphanContract.id}`]);
    expect(dryAll.matched.find((item) => item.id === `contract:${orphanContract.id}`)?.reason).toBe('orphaned');
    expect(dryAll.matched.find((item) => item.id === 'agent-hung')?.reason).toBe('hung');
    // Protected nodes MUST NOT be matched:
    expect(dryIds).not.toContain('agent-approval');
    expect(dryIds).not.toContain('agent-detached');
    expect(dryIds).not.toContain('agent-survive-session');
    expect(dryIds).not.toContain('schedule:nightly-check');
    expect(dryIds).not.toContain('trig-1');
    // Child nodes under the matched orphan contract MUST be deduplicated:
    expect(dryIds).not.toContain('agent-ctr-owner');
    expect(dryIds).not.toContain('agent-ctr-worker');
    expect(dryIds).not.toContain(`unit:${orphanContract.id}:u1`);

    // 2) Filter: orphaned only
    const dryOrphanedOnly = (await invokeOwner(catalog, 'fleet.clean', { dryRun: true, orphaned: true })) as FleetCleanResult;
    expect(dryOrphanedOnly.matched.map((item) => item.id)).toEqual([`contract:${orphanContract.id}`]);

    // 3) Filter: hung only
    const dryHungOnly = (await invokeOwner(catalog, 'fleet.clean', { dryRun: true, hung: true })) as FleetCleanResult;
    expect(dryHungOnly.matched.map((item) => item.id)).toEqual(['agent-hung']);

    // 4) Filter: projectRoot (/tmp/proj-beta -> only agent-hung)
    const dryProjectBeta = (await invokeOwner(catalog, 'fleet.clean', { dryRun: true, projectRoot: '/tmp/proj-beta' })) as FleetCleanResult;
    expect(dryProjectBeta.matched.map((item) => item.id)).toEqual(['agent-hung']);

    // 5) includeDetached: true reveals detached + survive-session orphans (still NEVER schedules/triggers/approvals)
    const dryWithDetached = (await invokeOwner(catalog, 'fleet.clean', {
      dryRun: true,
      orphaned: true,
      includeDetached: true,
    })) as FleetCleanResult;
    expect(dryWithDetached.matched.map((item) => item.id).sort()).toEqual([
      'agent-detached',
      'agent-survive-session',
      `contract:${orphanContract.id}`,
    ]);

    // 6) Live clean (default orphaned + hung, without includeDetached)
    const liveClean = (await invokeOwner(catalog, 'fleet.clean', {})) as FleetCleanResult;
    expect(liveClean.dryRun).toBe(false);
    expect(liveClean.stopped).toBe(2);
    expect(liveClean.skipped).toBe(dryAll.skipped);
    expect(liveClean.matched.every((item) => item.stopped)).toBe(true);
    expect(liveClean.affected).toContain(`contract:${orphanContract.id}`);
    expect(liveClean.affected).toContain('agent-ctr-worker');
    expect(liveClean.affected).toContain('agent-hung');
    // Protected nodes remain running and untouched!
    expect(cancelledAgents.has('agent-approval')).toBe(false);
    expect(cancelledAgents.has('agent-detached')).toBe(false);
    expect(cancelledAgents.has('agent-survive-session')).toBe(false);

    registry.dispose();
  });

  test('contract clientOrigin persists through serializeContract/deserializeContract and flows into ProcessNode.origin and work.list', async () => {
    const localHost = hostname();
    const origin: ProcessOrigin = {
      host: localHost,
      program: 'goodvibes',
      pid: process.pid,
      principal: 'local-owner',
      projectRoot: '/tmp/gv-roundtrip',
    };
    const original = makeContract({
      id: 'ctr-22222222',
      projectRoot: '/tmp/gv-roundtrip',
      clientOrigin: origin,
    });

    const json = serializeContract(original, 2_000);
    expect(json).not.toBeNull();
    const restored = deserializeContract(json!);
    expect(restored).not.toBeNull();
    expect(restored!.clientOrigin).toEqual(origin);

    // Invalid clientOrigin shape in a checkpoint is rejected by isContractShape.
    const corrupt = JSON.parse(json!) as { contract: Record<string, unknown> };
    corrupt.contract['clientOrigin'] = { pid: 'not-a-number' };
    expect(deserializeContract(JSON.stringify(corrupt))).toBeNull();

    // Flows into ProcessNode.origin + projectRoot via ProcessRegistry.
    const registry = createProcessRegistry({
      agentManager: { list: () => [], cancel: () => false },
      contractRunner: { list: () => [restored!], cancel: () => false },
      processManager: { list: () => [], stop: () => false, getStatus: () => undefined },
      watcherRegistry: { list: () => [], stopWatcher: () => null },
      workflow: {
        workflowManager: { list: () => [], cancel: () => false },
        hookActions: { list: () => [], remove: () => false, disable: () => false, enable: () => false },
        scheduleManager: { list: () => [], remove: () => false, disable: () => false, enable: () => false },
      },
      now: () => 5_000,
      timers: { setInterval: () => 1, clearInterval: () => {} },
    });
    const node = registry.getNode(`contract:${restored!.id}`);
    expect(node?.origin).toEqual(origin);
    expect(node?.projectRoot).toBe('/tmp/gv-roundtrip');
    registry.dispose();

    // Flows into work.list with live origin.alive evaluated.
    const catalog = new GatewayMethodCatalog();
    const reader: WorkLedgerReadClient = {
      projectId: 'proj-roundtrip',
      readSnapshot: async () => ({
        projectId: 'proj-roundtrip',
        revision: 1,
        cursor: 1,
        works: [
          {
            work: {
              id: 'w-1',
              title: restored!.ask,
              goal: restored!.goal,
              criteria: [restored!.criteria[0]!.text],
              revision: 1,
              criteriaRevision: 1,
              currentAttemptId: 'att-1',
              reportedState: 'in_progress',
              source: null,
              createdAt: 1_000,
              updatedAt: 2_000,
            },
            attempt: {
              id: 'att-1',
              workId: 'w-1',
              predecessorId: null,
              ownerId: 'local-owner',
              revision: 1,
              state: 'active',
              report: null,
              blocker: null,
              createdAt: 1_000,
              updatedAt: 2_000,
            },
            verification: { state: 'unverified', reason: '', evidence: null },
            attention: [],
          },
        ],
      }),
      history: async () => [],
      subscribe: () => () => {},
      dispose: () => {},
    };
    registerWorkGatewayMethods(catalog, {
      projectId: 'proj-roundtrip',
      reader,
      acquire: async () => ({
        statusByAttempt: () => ({
          kind: 'execution' as const,
          execution: { state: 'launch-claimed' } as never,
          contract: restored!,
          currentTarget: null,
          currentAttempt: true,
          recovery: 'available' as const,
          integration: { state: 'unavailable' as const, reason: 'unsupported-runner' as const },
        }),
      }),
    });

    const listed = (await invokeOwner(catalog, 'work.list')) as { readonly works: readonly WorkItemView[] };
    expect(listed.works.length).toBe(1);
    expect(listed.works[0]?.run?.origin).toEqual({ ...origin, alive: true });
  });

  test('IPv6 hosts, loopback processIdentity stamping, non-loopback anti-spoofing, and malformed processIdentity handling', () => {
    const localHost = hostname();
    const deadPid = findNonexistentPid();

    // IPv6 bracketed and bare host literals are accepted and normalized.
    const ipv6Bracketed = new Request('http://[::1]/api/control-plane/methods/fleet.snapshot/invoke', {
      headers: { [CALL_CLIENT_HOST_HEADER]: '[::1]', [CALL_CLIENT_PROGRAM_HEADER]: 'goodvibes' },
    });
    expect(readClientOriginHeaders(ipv6Bracketed)).toEqual({ program: 'goodvibes', host: '::1' });

    const ipv6Bare = new Request('http://[::1]/api/control-plane/methods/fleet.snapshot/invoke', {
      headers: { [CALL_CLIENT_HOST_HEADER]: 'fd00::1' },
    });
    expect(readClientOriginHeaders(ipv6Bare)).toEqual({ host: 'fd00::1' });

    // Non-loopback transport ('tls', 'tailnet', 'plain-network') MUST NOT allow host === localHost or pid spoofing.
    for (const transport of ['tls', 'tailnet', 'plain-network'] as const) {
      const spoofedSameHost = resolveClientOriginFromInvocation({
        context: {
          transport,
          principalId: 'remote-dev-1',
          clientKind: 'tui',
          call: {
            clientOrigin: { program: 'goodvibes', host: localHost, pid: process.pid },
          },
        },
      });
      expect(spoofedSameHost.host).toBeUndefined();
      expect(spoofedSameHost.pid).toBeUndefined();
      expect(spoofedSameHost.processIdentity).toBeUndefined();
      expect(spoofedSameHost.program).toBe('goodvibes');
      expect(spoofedSameHost.principal).toBe('remote-dev-1');

      const remoteDistinctHost = resolveClientOriginFromInvocation({
        context: {
          transport,
          principalId: 'remote-dev-1',
          call: {
            clientOrigin: { program: 'goodvibes', host: 'remote-laptop.local', pid: process.pid },
          },
        },
      });
      expect(remoteDistinctHost.host).toBe('remote-laptop.local');
      expect(remoteDistinctHost.pid).toBeUndefined();
      expect(remoteDistinctHost.processIdentity).toBeUndefined();
    }

    // Loopback transport captures localHost and Linux processIdentity right at request time.
    const loopbackOrigin = resolveClientOriginFromInvocation({
      context: {
        transport: 'loopback',
        principalId: 'local-owner',
        call: {
          clientOrigin: { program: 'goodvibes', pid: process.pid },
        },
      },
    });
    expect(loopbackOrigin.host).toBe(localHost);
    expect(loopbackOrigin.pid).toBe(process.pid);
    if (process.platform === 'linux') {
      expect(loopbackOrigin.processIdentity).toBe(processIdentity(process.pid));
    }

    // Malformed processIdentity is rejected by isValidProcessOrigin and ignored in evaluateOriginAlive
    // so a dead PID with a corrupt processIdentity string still evaluates false (never falsely alive).
    expect(isValidProcessOrigin({ host: localHost, pid: process.pid, processIdentity: 'not-valid' })).toBe(false);
    expect(isValidProcessOrigin({ host: localHost, pid: process.pid, processIdentity: `${process.pid}:12345` })).toBe(true);
    expect(
      evaluateOriginAlive(
        { host: localHost, pid: deadPid, processIdentity: 'malformed-value' },
        localHost,
      ),
    ).toBe(false);
  });

  test('fleet.clean enforces symmetric hung/orphan safety guards, bidirectional stalledForMs, blocked contracts, survive groups, and non-admin ownership/cascade safety', async () => {
    const localHost = hostname();
    const deadPid = findNonexistentPid();
    const capturedAt = 1_000_000;

    const makeNode = (overrides: Partial<ProcessNode> & { readonly id: string; readonly kind: ProcessNode['kind'] }): ProcessNode => ({
      serves: 'you',
      label: overrides.id,
      state: 'thinking',
      startedAt: capturedAt - 10_000,
      elapsedMs: 10_000,
      costState: 'unpriced',
      capabilities: { interruptible: true, killable: true, pausable: false, resumable: false, steerable: false },
      ...overrides,
    });

    // Verify adaptContractGroup populates sessionRef for survive-policy session protection.
    const surviveContract = makeContract({
      id: 'ctr-survive',
      sessionId: 'sess-survive-2',
      ownerAgentId: 'agent-survive-owner',
      projectRoot: '/tmp/proj-survive',
      clientOrigin: { host: localHost, program: 'goodvibes', pid: deadPid, principal: 'local-owner' },
      groups: [
        {
          id: 'g1',
          title: 'Survive group',
          goal: 'Keep running',
          kind: 'work',
          dependsOn: [],
          criteria: [],
          unitIds: [],
          status: 'running',
          checks: [],
          fixRounds: 0,
          usage: emptyWorkItemUsage(),
        },
      ],
    });
    const adaptedGroup = adaptContractGroup(
      surviveContract.groups[0]!,
      surviveContract,
      [makeNode({ id: 'agent-survive-worker', kind: 'agent', state: 'stalled', startedAt: capturedAt - 600_000 })],
      capturedAt,
    );
    expect(adaptedGroup.sessionRef).toEqual({ sessionId: 'sess-survive-2', agentId: 'agent-survive-owner' });

    const nodes: ProcessNode[] = [
      // Stalled trigger & watcher: NEVER auto-cleaned as hung.
      makeNode({ id: 'trig-stalled', kind: 'trigger', state: 'stalled', startedAt: capturedAt - 900_000 }),
      makeNode({ id: 'watch-stalled', kind: 'watcher', state: 'stalled', startedAt: capturedAt - 900_000 }),
      // Detached stalled agent & child of detached ancestor: NEVER auto-cleaned as hung unless includeDetached.
      makeNode({
        id: 'agent-detached-stalled',
        kind: 'agent',
        state: 'stalled',
        startedAt: capturedAt - 900_000,
        origin: { host: localHost, program: 'goodvibes', pid: process.pid, detached: true, principal: 'local-owner' },
      }),
      makeNode({
        id: 'agent-child-of-detached',
        kind: 'agent',
        parentId: 'agent-detached-stalled',
        state: 'stalled',
        startedAt: capturedAt - 900_000,
        origin: { host: localHost, program: 'goodvibes', pid: deadPid, principal: 'local-owner' },
      }),
      // Awaiting-approval agent whose client PID exited: NEVER auto-cleaned as orphaned.
      makeNode({
        id: 'agent-approval-orphan',
        kind: 'agent',
        state: 'awaiting-approval',
        needsAttention: { reason: 'approval', detail: 'bash' },
        origin: { host: localHost, program: 'goodvibes', pid: deadPid, principal: 'local-owner' },
      }),
      // Dependency-blocked contract group & unit (status: 'blocked' maps to state: 'stalled'): NOT hung.
      makeNode({
        id: 'group:ctr-blk:g2',
        kind: 'contract-group',
        state: 'stalled',
        startedAt: capturedAt - 900_000,
        raw: { contract: surviveContract, group: { id: 'g2', status: 'blocked' } },
      }),
      makeNode({
        id: 'unit:ctr-blk:u2',
        kind: 'contract-unit',
        state: 'stalled',
        startedAt: capturedAt - 900_000,
        raw: { contract: surviveContract, unit: { id: 'u2', status: 'blocked' } },
      }),
      // Survive-policy contract group & child unit agent (dead PID + stalled): protected via sessionRef + parentId walk.
      {
        ...adaptedGroup,
        state: 'stalled',
        capabilities: { ...adaptedGroup.capabilities, killable: true },
      },
      makeNode({
        id: 'agent-under-survive-group',
        kind: 'agent',
        parentId: adaptedGroup.id,
        state: 'stalled',
        startedAt: capturedAt - 900_000,
        origin: { host: localHost, program: 'goodvibes', pid: deadPid, principal: 'local-owner' },
      }),
      // Stalled briefly (25s): matched by default hung, NOT matched when stalledForMs: 600_000.
      makeNode({
        id: 'agent-stalled-25s',
        kind: 'agent',
        state: 'stalled',
        startedAt: capturedAt - 25_000,
        currentActivity: { kind: 'tool', text: 'read', at: capturedAt - 25_000 },
        origin: { host: localHost, program: 'goodvibes', pid: process.pid, principal: 'user-a' },
      }),
      // Quiet in 'thinking' state for 90s (before 5m node.stall): matched when stalledForMs: 60_000.
      makeNode({
        id: 'agent-quiet-90s',
        kind: 'agent',
        state: 'thinking',
        startedAt: capturedAt - 90_000,
        currentActivity: { kind: 'phase', text: 'planning', at: capturedAt - 90_000 },
        origin: { host: localHost, program: 'goodvibes', pid: process.pid, principal: 'user-a' },
      }),
      // Another user's orphaned agent: non-admin 'user-a' MUST NOT match or kill it.
      makeNode({
        id: 'agent-user-b-orphan',
        kind: 'agent',
        state: 'thinking',
        origin: { host: localHost, program: 'goodvibes', pid: deadPid, principal: 'user-b' },
      }),
      // Ancestor owned by 'user-a' with a live descendant owned by 'user-b':
      // non-admin 'user-a' MUST NOT cascade-kill this ancestor!
      makeNode({
        id: 'agent-user-a-parent',
        kind: 'agent',
        state: 'thinking',
        origin: { host: localHost, program: 'goodvibes', pid: deadPid, principal: 'user-a' },
      }),
      makeNode({
        id: 'agent-user-b-child',
        kind: 'agent',
        parentId: 'agent-user-a-parent',
        state: 'thinking',
        origin: { host: localHost, program: 'goodvibes', pid: process.pid, principal: 'user-b' },
      }),
    ];

    const killedRoots: string[] = [];
    const fakeRegistry: FleetCleanRegistry = {
      query: () => ({ capturedAt, nodes }),
      kill: (id) => {
        killedRoots.push(id);
        return [id];
      },
    };
    const cleanHandler = createFleetCleanHandler(fakeRegistry, {
      daemonInfo: () => ({ host: localHost, pid: process.pid, version: '3.9.3', startedAt: 1_000 }),
      isDetachedSurviveSession: (sessionId) => sessionId === 'sess-survive-2',
    });

    // Admin dry-run with stalledForMs: 600_000 -> excludes 25s-stalled, 90s-quiet, trigger, watcher, detached, approval-orphan, blocked, survive!
    const highThreshold = (await cleanHandler({
      body: { dryRun: true, hung: true, stalledForMs: 600_000 },
      context: { admin: true, principalId: 'local-owner' },
    })) as FleetCleanResult;
    expect(highThreshold.matched).toEqual([]);

    // Admin dry-run with stalledForMs: 60_000 -> catches 90s-quiet 'thinking' agent, skips 25s-stalled and all protected kinds!
    const lowThreshold = (await cleanHandler({
      body: { dryRun: true, hung: true, stalledForMs: 60_000 },
      context: { admin: true, principalId: 'local-owner' },
    })) as FleetCleanResult;
    expect(lowThreshold.matched.map((item) => item.id)).toEqual(['agent-quiet-90s']);

    // Admin dry-run orphaned -> approval-orphan and survive-group descendants are NEVER matched.
    const adminOrphaned = (await cleanHandler({
      body: { dryRun: true, orphaned: true },
      context: { admin: true, principalId: 'local-owner' },
    })) as FleetCleanResult;
    expect(adminOrphaned.matched.map((item) => item.id).sort()).toEqual([
      'agent-user-a-parent',
      'agent-user-b-orphan',
    ]);

    // Non-admin without principalId matches and stops nothing.
    const anonResult = (await cleanHandler({
      body: { dryRun: false },
      context: { admin: false },
    })) as FleetCleanResult;
    expect(anonResult.matched).toEqual([]);
    expect(anonResult.stopped).toBe(0);
    expect(killedRoots).toEqual([]);

    // Non-admin 'user-a' can clean only its own safe nodes (agent-stalled-25s),
    // NEVER touches 'user-b's orphan, and NEVER cascade-kills 'agent-user-a-parent' because of live child 'agent-user-b-child'!
    const userAResult = (await withRecordReach(
      (kind, id) => kind === 'task' && id !== 'agent-user-b-child',
      () => cleanHandler({
        body: { dryRun: false },
        context: { admin: false, principalId: 'user-a' },
      }),
    )) as FleetCleanResult;
    expect(userAResult.matched.map((item) => item.id)).toEqual(['agent-stalled-25s']);
    expect(userAResult.stopped).toBe(1);
    expect(killedRoots).toEqual(['agent-stalled-25s']);
  });

  test('hosted session clientOrigin validates on disk, flows through create/list with live alive evaluation, and forwards on dispatch', async () => {
    const localHost = hostname();
    const deadPid = findNonexistentPid();

    // Store validation accepts valid clientOrigin and rejects malformed clientOrigin / processIdentity.
    const validEnvelope = {
      version: CURRENT_HOSTED_SESSION_VERSION,
      record: {
        id: 'hs-valid-1',
        workspaceRoot: '/tmp/gv-hosted',
        title: 'Hosted session',
        status: 'idle',
        detachPolicy: null,
        effectiveDetachPolicy: 'kill',
        attachedClients: [],
        createdAt: 1_000,
        updatedAt: 1_000,
        turnCount: 0,
        messageCount: 0,
        restoredFromDisk: false,
        contractIds: [],
        clientOrigin: { host: localHost, program: 'goodvibes', pid: process.pid, processIdentity: `${process.pid}:12345` },
      },
      conversation: null,
    };
    expect(describeInvalidPersistedHostedSession(validEnvelope)).toBeNull();
    expect(
      describeInvalidPersistedHostedSession({
        ...validEnvelope,
        record: { ...validEnvelope.record, clientOrigin: { pid: process.pid, processIdentity: 'bad-id' } },
      }),
    ).toBe('invalid client origin provenance');

    // Disk roundtrip through HostedSessionStore preserves clientOrigin cleanly.
    const storeDir = mkdtempSync(join(tmpdir(), 'gv-hs-origin-'));
    try {
      const store = new HostedSessionStore(storeDir, {
        maxSessions: 10,
        maxMessagesPerSession: 50,
        terminatedRetentionMs: 60_000,
      });
      await store.save(validEnvelope.record as HostedSessionRecord, null);
      const loaded = await store.load(2_000);
      expect(loaded.rejected).toEqual([]);
      expect(loaded.restored.length).toBe(1);
      expect(loaded.restored[0]?.record.clientOrigin).toEqual(validEnvelope.record.clientOrigin);
    } finally {
      rmSync(storeDir, { recursive: true, force: true });
    }

    // Hosted session create & list handlers persist clientOrigin on the record and evaluate alive (no WeakMap).
    const storedRecords: HostedSessionRecord[] = [];
    const fakeService: HostedSessionVerbService = {
      create: async (input: CreateHostedSessionInput) => {
        const record: HostedSessionRecord = {
          id: `hs-${storedRecords.length + 1}`,
          workspaceRoot: input.workspaceRoot,
          title: input.title ?? 'Session',
          status: 'idle',
          detachPolicy: input.detachPolicy ?? null,
          effectiveDetachPolicy: input.detachPolicy ?? 'kill',
          attachedClients: [],
          createdAt: 1_000,
          updatedAt: 1_000,
          turnCount: 0,
          messageCount: 0,
          restoredFromDisk: false,
          contractIds: [],
          ...(input.clientOrigin ? { clientOrigin: input.clientOrigin } : {}),
        };
        storedRecords.push(record);
        return record;
      },
      attach: async () => { throw new Error('unused'); },
      detach: async () => { throw new Error('unused'); },
      kill: async () => { throw new Error('unused'); },
      list: () => storedRecords,
      readHistory: async () => { throw new Error('unused'); },
      isOwnedBy: () => true,
      ownersOf: () => ['local-owner'],
      share: async (sessionId, principalId) => {
        const session = storedRecords.find((s) => s.id === sessionId)!;
        return { session, owners: ['local-owner', principalId], added: true };
      },
      unshare: async (sessionId) => {
        const session = storedRecords.find((s) => s.id === sessionId)!;
        return { session, owners: ['local-owner'], removed: true };
      },
    };

    const createHandler = createHostedSessionCreateHandler(fakeService);
    const listHandler = createHostedSessionListHandler(fakeService);
    const shareHandler = createHostedSessionShareHandler(fakeService);
    const unshareHandler = createHostedSessionUnshareHandler(fakeService);

    const createdRes = (await createHandler({
      body: { workspaceRoot: '/tmp/gv-hosted' },
      context: {
        admin: true,
        principalId: 'local-owner',
        transport: 'loopback',
        call: { clientOrigin: { program: 'goodvibes', host: localHost, pid: process.pid } },
      },
    })) as { readonly session: HostedSessionRecord };
    expect(createdRes.session.clientOrigin?.alive).toBe(true);
    expect(createdRes.session.clientOrigin?.pid).toBe(process.pid);

    // Add a second record with a dead same-host PID directly to the backing store.
    storedRecords.push({
      ...storedRecords[0]!,
      id: 'hs-dead-origin',
      clientOrigin: { host: localHost, program: 'goodvibes', pid: deadPid },
    });

    const listRes = (await listHandler({
      body: {},
      context: { admin: true, principalId: 'local-owner' },
    })) as { readonly sessions: readonly HostedSessionRecord[] };
    const listedById = new Map(listRes.sessions.map((s) => [s.id, s]));
    expect(listedById.get('hs-1')?.clientOrigin?.alive).toBe(true);
    expect(listedById.get('hs-dead-origin')?.clientOrigin?.alive).toBe(false);

    // sessions.hosted.share and unshare also evaluate clientOrigin.alive on the returned session.
    const shareLive = (await shareHandler({
      body: { sessionId: 'hs-1', principalId: 'user-b' },
      context: { admin: true, principalId: 'local-owner' },
    })) as { readonly session: HostedSessionRecord };
    expect(shareLive.session.clientOrigin?.alive).toBe(true);

    const shareDead = (await shareHandler({
      body: { sessionId: 'hs-dead-origin', principalId: 'user-b' },
      context: { admin: true, principalId: 'local-owner' },
    })) as { readonly session: HostedSessionRecord };
    expect(shareDead.session.clientOrigin?.alive).toBe(false);

    const unshareDead = (await unshareHandler({
      body: { sessionId: 'hs-dead-origin', principalId: 'user-b' },
      context: { admin: true, principalId: 'local-owner' },
    })) as { readonly session: HostedSessionRecord };
    expect(unshareDead.session.clientOrigin?.alive).toBe(false);

    // Dispatch-owned hosted session created by contract-work-adapter forwards currentInvocationClientOrigin().
    let dispatchedOrigin: ProcessOrigin | undefined;
    const ambientOrigin: ProcessOrigin = { host: localHost, program: 'goodvibes-agent', pid: process.pid };
    const workAdapter = createHostedContractWorkAdapter({
      workspaceRoot: '/tmp/gv-hosted',
      hostedSessions: {
        create: async (input) => {
          dispatchedOrigin = input.clientOrigin;
          return fakeService.create(input);
        },
        hosts: () => true,
      },
      runner: {
        start: async () => ({
          replayed: false,
          ownerAgentId: 'agent-owner-1',
          contract: makeContract({ id: 'ctr-dispatch', sessionId: 'hs-3', status: 'running' }),
        }),
        get: () => null,
        cancel: () => false,
      },
    });
    await withInvocationClientOrigin(ambientOrigin, () => workAdapter.dispatch({
      task: 'Run dispatched contract',
      metadata: { workspaceRoot: '/tmp/gv-hosted' },
    }));
    expect(dispatchedOrigin).toEqual(ambientOrigin);
  });

  test('secondary paths: workLedger.execution.resume binds ambient origin and WS upgrade forwards clientOrigin on call frames', async () => {
    const localHost = hostname();

    // 1) workLedger.execution.resume wraps execution.resume in withInvocationClientOrigin.
    const catalog = new GatewayMethodCatalog();
    let resumedAmbientOrigin: ProcessOrigin | undefined;
    const target = { workId: 'w-1', attemptId: 'att-1', workRevision: 1, criteriaRevision: 1, attemptRevision: 1 };
    registerNativeWorkExecutionGatewayMethods(catalog, {
      projectId: 'proj-resume',
      acquire: async () => ({
        start: async () => ({} as never),
        cancel: async () => ({} as never),
        cancelTarget: async () => ({} as never),
        settle: async () => ({} as never),
        statusByAttempt: () => ({
          kind: 'execution' as const,
          execution: {
            projectId: 'proj-resume',
            target,
            state: 'launch-claimed' as const,
            request: { key: 'req-1' },
            receipt: null,
          } as never,
          contract: null,
          currentTarget: target,
          currentAttempt: true,
          recovery: 'available' as const,
          integration: { state: 'unavailable' as const, reason: 'unsupported-runner' as const },
        }),
        resume: async () => {
          resumedAmbientOrigin = currentInvocationClientOrigin();
          return {} as never;
        },
      }),
    });

    await catalog.invoke('workLedger.execution.resume', {
      query: {},
      body: {
        projectId: 'proj-resume',
        workId: 'w-1',
        attemptId: 'att-1',
        expectedRevision: { work: 1, criteria: 1, attempt: 1 },
      },
      isAuthorized: () => true,
      nativeExecutionAuthority: {
        current: () => ({
          kind: 'local' as const,
          tokenId: 'tok-local',
          principalId: 'local-owner',
          authorityId: 'local-owner',
          authorityRevision: 'tok-local',
          scopes: ['read:work-ledger', 'write:fleet'],
        }),
        withCurrent: async (_expected, callback) => callback(() => ({
          kind: 'local' as const,
          tokenId: 'tok-local',
          principalId: 'local-owner',
          authorityId: 'local-owner',
          authorityRevision: 'tok-local',
          scopes: ['read:work-ledger', 'write:fleet'],
        })),
      },
      context: {
        principalId: 'local-owner',
        principalKind: 'user',
        credentialKind: 'local',
        actor: { class: 'owner', id: 'local-owner', scopes: 'all', via: 'local' },
        admin: true,
        scopes: ['read:work-ledger', 'write:fleet'],
        transport: 'loopback',
        clientKind: 'tui',
        call: {
          project: '/tmp/gv-resume',
          clientOrigin: { program: 'goodvibes', host: localHost, pid: process.pid },
        },
      },
    });
    expect(resumedAmbientOrigin?.program).toBe('goodvibes');
    expect(resumedAmbientOrigin?.pid).toBe(process.pid);
    expect(resumedAmbientOrigin?.host).toBe(localHost);
    expect(resumedAmbientOrigin?.projectRoot).toBe('/tmp/gv-resume');

    // 2) ControlPlaneWebSocketHelper captures x-goodvibes-client-* on local upgrade and attaches call.clientOrigin on call frames.
    let upgradedData: ControlPlaneWebSocketData | undefined;
    const wsCalls: Array<{
      readonly callOrigin?: { readonly program?: string | undefined; readonly pid?: number | undefined; readonly host?: string | undefined } | undefined;
      readonly principal?: RequestPrincipal | undefined;
    }> = [];
    let currentAuthRev = 1;
    const wsHelper = new ControlPlaneWebSocketHelper(
      {
        controlPlaneGateway: {
          touchWebSocketClient: () => {},
          authenticateClient: () => {},
          regrantClient: () => {},
        },
      } as never,
      {
        extractAuthToken: () => 'tok-ws',
        authenticateRequest: (req: Request) => ({
          principal: {
            principalId: 'local-owner',
            principalKind: 'user' as const,
            credentialKind: 'local' as const,
            actor: { class: 'owner' as const, id: 'local-owner', scopes: 'all' as const, via: 'local' as const },
            scopes: ['*'],
            scopeSet: new Set(['*']),
            admin: true,
            authRevision: currentAuthRev,
            transport: req.url.startsWith('https:') ? ('tls' as const) : ('loopback' as const),
          },
        }),
        describeRequestPrincipal: () => ({
          principalId: 'local-owner',
          principalKind: 'user' as const,
          credentialKind: 'shared-token' as const,
          actor: { class: 'owner' as const, id: 'local-owner', scopes: 'all' as const, via: 'shared-token' as const },
          scopes: ['*'],
          scopeSet: new Set(['*']),
          admin: true,
          authRevision: currentAuthRev,
        }),
        ownerIdentity: () => ({ ownerUser: null }),
        clientAddress: () => '127.0.0.1',
        authRevision: () => currentAuthRev,
      } as never,
      {
        invokeGatewayMethodCall: async (input) => {
          wsCalls.push({ callOrigin: input.context?.call?.clientOrigin, principal: input.principal });
          return { status: 200, ok: true, body: { ok: true } };
        },
        invokeWebSocketControlPlaneCall: async () => ({ status: 200, ok: true, body: { ok: true } }),
      },
    );

    const upgradeReq = new Request('http://127.0.0.1/api/control-plane/ws?clientKind=tui', {
      headers: {
        Authorization: 'Bearer tok-ws',
        [CALL_CLIENT_PROGRAM_HEADER]: 'goodvibes-tui',
        [CALL_CLIENT_PID_HEADER]: String(process.pid),
        [CALL_CLIENT_HOST_HEADER]: '[::1]',
      },
    });
    bindLocalOrigin(upgradeReq);
    const upgradeOutcome = wsHelper.tryUpgradeControlPlaneWebSocket(upgradeReq, {
      upgrade: (_req, opts) => {
        upgradedData = opts?.data as ControlPlaneWebSocketData;
        return true;
      },
    });
    expect(upgradeOutcome).toBe('upgraded');
    expect(upgradedData).toBeDefined();
    expect(upgradedData!.transport).toBe('loopback');
    upgradedData!.clientId = 'ws-client-1';

    const sentFrames: string[] = [];
    await wsHelper.handleControlPlaneWebSocketMessage(
      { data: upgradedData!, send: (msg) => { sentFrames.push(msg); } },
      JSON.stringify({ type: 'call', id: 'c-1', methodId: 'fleet.snapshot', body: {} }),
    );
    expect(wsCalls.at(-1)?.callOrigin).toEqual({
      program: 'goodvibes-tui',
      pid: process.pid,
      host: '::1',
    });
    expect(wsCalls.at(-1)?.principal?.transport).toBe('loopback');
    expect(sentFrames.length).toBe(1);

    // 3) Remote WS upgrade preserves transport across in-band auth frame AND authRevision refresh,
    //    and strips spoofed same-host PID/host hints at upgrade time.
    let remoteData: ControlPlaneWebSocketData | undefined;
    const remoteReq = new Request('https://remote.example.com/api/control-plane/ws?clientKind=tui', {
      headers: {
        Authorization: 'Bearer tok-ws',
        [CALL_CLIENT_PROGRAM_HEADER]: 'goodvibes-tui',
        [CALL_CLIENT_PID_HEADER]: String(process.pid),
        [CALL_CLIENT_HOST_HEADER]: localHost,
      },
    });
    const remoteOutcome = wsHelper.tryUpgradeControlPlaneWebSocket(remoteReq, {
      upgrade: (_req, opts) => {
        remoteData = opts?.data as ControlPlaneWebSocketData;
        return true;
      },
    });
    expect(remoteOutcome).toBe('upgraded');
    expect(remoteData).toBeDefined();
    expect(remoteData!.localOrigin).toBe(false);
    expect(remoteData!.transport).toBe('tls');
    remoteData!.clientId = 'ws-remote-1';

    // In-band auth frame MUST preserve transport: 'tls'
    await wsHelper.handleControlPlaneWebSocketMessage(
      { data: remoteData!, send: () => {} },
      JSON.stringify({ type: 'auth', token: 'tok-ws-2' }),
    );
    expect(remoteData!.principal?.transport).toBe('tls');

    // authRevision bump forces socketPrincipalCurrent refresh; transport: 'tls' MUST still be preserved!
    currentAuthRev = 2;
    const beforeRemoteCallCount = wsCalls.length;
    await wsHelper.handleControlPlaneWebSocketMessage(
      { data: remoteData!, send: () => {} },
      JSON.stringify({ type: 'call', id: 'c-2', methodId: 'fleet.snapshot', body: {} }),
    );
    expect(wsCalls.length).toBe(beforeRemoteCallCount + 1);
    const remoteCall = wsCalls.at(-1);
    expect(remoteCall?.principal?.transport).toBe('tls');
    expect(remoteCall?.callOrigin).toEqual({ program: 'goodvibes-tui' });
    const resolvedRemote = resolveClientOriginFromInvocation({
      context: {
        transport: remoteCall?.principal?.transport,
        principalId: 'local-owner',
        call: { clientOrigin: { program: 'goodvibes-tui', host: localHost, pid: process.pid } },
      },
    });
    expect(resolvedRemote.host).toBeUndefined();
    expect(resolvedRemote.pid).toBeUndefined();
  });

  test('healthy long-running contract advances currentActivity.at and fleet.clean never cascade-kills progressing or protected descendants', async () => {
    const localHost = hostname();
    const deadPid = findNonexistentPid();
    let currentNow = 700_000;
    const runtimeBus = new RuntimeEventBus();

    const liveOrigin: ProcessOrigin = {
      host: localHost,
      program: 'goodvibes',
      pid: process.pid,
      principal: 'local-owner',
      projectRoot: '/tmp/proj-long',
    };

    const longContract = makeContract({
      id: 'ctr-longrun1',
      projectRoot: '/tmp/proj-long',
      ownerAgentId: 'agent-long-owner',
      clientOrigin: liveOrigin,
      status: 'running',
      createdAt: 10_000, // 690s (>10m) ago
      groups: [
        {
          id: 'g1',
          title: 'Build',
          goal: 'Implement feature',
          kind: 'work',
          dependsOn: [],
          criteria: [],
          unitIds: ['u1'],
          status: 'running',
          checks: [],
          fixRounds: 0,
          usage: emptyWorkItemUsage(),
        },
      ],
      units: [
        {
          id: 'u1',
          groupId: 'g1',
          title: 'Write module',
          goal: 'Write module',
          brief: 'Write module',
          role: 'implement',
          dependsOn: [],
          files: [],
          attempts: 1,
          criteria: [],
          status: 'running',
          agentIds: ['agent-long-worker'],
          activeAgentId: 'agent-long-worker',
          checks: [],
          nudges: [],
          fixRounds: 0,
          freshAgents: 0,
          transportRetries: 0,
          touchedPaths: [],
          usage: emptyWorkItemUsage(),
        },
      ],
    });

    const workerAgent = makeAgentRecord({
      id: 'agent-long-worker',
      contractId: longContract.id,
      contractRole: 'unit',
      contractUnitId: 'u1',
      workingDirectory: '/tmp/proj-long',
      clientOrigin: liveOrigin,
      startedAt: 15_000,
    });

    const registry = createProcessRegistry({
      agentManager: {
        list: () => [workerAgent],
        cancel: () => false,
      },
      contractRunner: {
        list: () => [longContract],
        cancel: () => false,
      },
      processManager: { list: () => [], stop: () => false, getStatus: () => undefined },
      watcherRegistry: { list: () => [], stopWatcher: () => null },
      workflow: {
        workflowManager: { list: () => [], cancel: () => false },
        hookActions: { list: () => [], remove: () => false, disable: () => false, enable: () => false },
        scheduleManager: { list: () => [], remove: () => false, disable: () => false, enable: () => false },
      },
      runtimeBus,
      now: () => currentNow,
      timers: { setInterval: () => 1, clearInterval: () => {} },
    });

    // Emit activity for the live worker 1s before snapshot!
    currentNow = 699_000;
    runtimeBus.emit(
      'agents',
      createEventEnvelope(
        'AGENT_PROGRESS',
        {
          type: 'AGENT_PROGRESS',
          agentId: 'agent-long-worker',
          progress: 'Turn 12 · Edit',
        },
        { sessionId: 'sess-1', source: 'test' },
      ),
    );
    await Promise.resolve();
    currentNow = 700_000;

    const snap = registry.query();
    const byId = new Map(snap.nodes.map((node) => [node.id, node]));
    const contractNode = byId.get(`contract:${longContract.id}`);
    const groupNode = byId.get(`group:${longContract.id}:g1`);
    const unitNode = byId.get(`unit:${longContract.id}:u1`);

    expect(contractNode?.currentActivity?.at).toBe(699_000);
    expect(groupNode?.currentActivity?.at).toBe(699_000);
    expect(unitNode?.currentActivity?.at).toBe(699_000);
    expect(contractNode?.stall).toBeUndefined();
    expect(groupNode?.stall).toBeUndefined();
    expect(unitNode?.stall).toBeUndefined();

    const cleanLong = createFleetCleanHandler(registry, {
      daemonInfo: () => ({ host: localHost, pid: process.pid, version: '3.9.3', startedAt: 1_000 }),
    });
    const hungDefault = (await cleanLong({
      body: { dryRun: true, hung: true },
      context: { admin: true, principalId: 'local-owner' },
    })) as FleetCleanResult;
    expect(hungDefault.matched).toEqual([]);

    const hungShort = (await cleanLong({
      body: { dryRun: true, hung: true, stalledForMs: 60_000 },
      context: { admin: true, principalId: 'local-owner' },
    })) as FleetCleanResult;
    expect(hungShort.matched).toEqual([]);
    registry.dispose();

    // Defense-in-depth + A-High #3 descendant protection on cascade kill:
    const capturedAt = 1_000_000;
    const makeNode = (overrides: Partial<ProcessNode> & { readonly id: string; readonly kind: ProcessNode['kind'] }): ProcessNode => ({
      serves: 'you',
      label: overrides.id,
      state: 'thinking',
      startedAt: capturedAt - 600_000,
      elapsedMs: 600_000,
      costState: 'unpriced',
      capabilities: { interruptible: true, killable: true, pausable: false, resumable: false, steerable: false },
      ...overrides,
    });

    const deadOrigin: ProcessOrigin = { host: localHost, program: 'goodvibes', pid: deadPid, principal: 'local-owner' };
    const syntheticNodes: ProcessNode[] = [
      // 1) Stalled container with an actively progressing live child -> NOT hung!
      makeNode({
        id: 'contract:ctr-progressing',
        kind: 'contract',
        state: 'stalled',
        currentActivity: { kind: 'phase', text: 'running', at: capturedAt - 600_000 },
        stall: { since: capturedAt - 600_000, quietForMs: 600_000 },
        origin: liveOrigin,
      }),
      makeNode({
        id: 'agent:active-child',
        kind: 'agent',
        parentId: 'contract:ctr-progressing',
        state: 'thinking',
        currentActivity: { kind: 'tool', text: 'read', at: capturedAt - 1_000 },
        origin: liveOrigin,
      }),

      // 2) Orphaned & hung parent with child in awaiting-approval -> MUST NOT cascade-kill!
      makeNode({
        id: 'contract:ctr-approval-child',
        kind: 'contract',
        state: 'stalled',
        stall: { since: capturedAt - 600_000, quietForMs: 600_000 },
        origin: deadOrigin,
      }),
      makeNode({
        id: 'agent:child-awaiting-approval',
        kind: 'agent',
        parentId: 'contract:ctr-approval-child',
        state: 'awaiting-approval',
        needsAttention: { reason: 'approval', detail: 'bash' },
        origin: deadOrigin,
      }),

      // 3) Orphaned & hung parent with child needing best-of-N pick -> MUST NOT cascade-kill!
      makeNode({
        id: 'contract:ctr-pick-child',
        kind: 'contract',
        state: 'stalled',
        stall: { since: capturedAt - 600_000, quietForMs: 600_000 },
        origin: deadOrigin,
      }),
      makeNode({
        id: 'unit:ctr-pick-child:u1',
        kind: 'contract-unit',
        parentId: 'contract:ctr-pick-child',
        state: 'idle',
        needsAttention: { reason: 'pick', detail: 'Pick winning attempt' },
        origin: deadOrigin,
      }),

      // 4) Orphaned & hung parent with child needing merge-conflict resolution -> MUST NOT cascade-kill!
      makeNode({
        id: 'contract:ctr-conflict-child',
        kind: 'contract',
        state: 'stalled',
        stall: { since: capturedAt - 600_000, quietForMs: 600_000 },
        origin: deadOrigin,
      }),
      makeNode({
        id: 'unit:ctr-conflict-child:u1',
        kind: 'contract-unit',
        parentId: 'contract:ctr-conflict-child',
        state: 'paused',
        needsAttention: { reason: 'conflict', detail: 'src/index.ts' },
        origin: deadOrigin,
      }),

      // 5) Orphaned & hung parent with detached live child -> MUST NOT cascade-kill unless includeDetached!
      makeNode({
        id: 'agent:parent-with-detached-child',
        kind: 'agent',
        state: 'stalled',
        stall: { since: capturedAt - 600_000, quietForMs: 600_000 },
        origin: deadOrigin,
      }),
      makeNode({
        id: 'agent:detached-child',
        kind: 'agent',
        parentId: 'agent:parent-with-detached-child',
        state: 'stalled',
        stall: { since: capturedAt - 600_000, quietForMs: 600_000 },
        origin: { ...deadOrigin, detached: true },
      }),
    ];

    const killed: string[] = [];
    const syntheticClean = createFleetCleanHandler(
      {
        query: () => ({ capturedAt, nodes: syntheticNodes }),
        kill: (id) => { killed.push(id); return [id]; },
      },
      { daemonInfo: () => ({ host: localHost, pid: process.pid, version: '3.9.3', startedAt: 1_000 }) },
    );

    const orphanRes = (await syntheticClean({
      body: { dryRun: false, orphaned: true },
      context: { admin: true, principalId: 'local-owner' },
    })) as FleetCleanResult;
    expect(orphanRes.matched).toEqual([]);
    expect(killed).toEqual([]);

    const hungRes = (await syntheticClean({
      body: { dryRun: false, hung: true },
      context: { admin: true, principalId: 'local-owner' },
    })) as FleetCleanResult;
    expect(hungRes.matched).toEqual([]);
    expect(killed).toEqual([]);

    const hungCustomRes = (await syntheticClean({
      body: { dryRun: false, hung: true, stalledForMs: 60_000 },
      context: { admin: true, principalId: 'local-owner' },
    })) as FleetCleanResult;
    expect(hungCustomRes.matched).toEqual([]);
    expect(killed).toEqual([]);
  });

  test('Round-2 Track B: origin binding on dispatch/REST/hosted turns, survive detached projection, status alignment, percent-encoded headers, and fleet.clean boolean validation', async () => {
    const localHost = hostname();
    const deadPid = findNonexistentPid();
    const makeNode = (overrides: Partial<ProcessNode> & { readonly id: string; readonly kind: ProcessNode['kind'] }): ProcessNode => ({
      serves: 'you',
      label: overrides.id,
      state: 'thinking',
      startedAt: 1_000,
      elapsedMs: 600_000,
      costState: 'unpriced',
      capabilities: { interruptible: true, killable: true, pausable: false, resumable: false, steerable: false },
      ...overrides,
    });

    // 1. ControlPlaneDispatchHelper binds withInvocationClientOrigin centrally around handler-registered AND HTTP-delegated verbs.
    const catalog = new GatewayMethodCatalog();
    let handlerOrigin: ProcessOrigin | undefined;
    const snapDesc = catalog.get('fleet.snapshot');
    if (snapDesc) {
      catalog.register(snapDesc, () => {
        handlerOrigin = currentInvocationClientOrigin();
        return { capturedAt: 1, nodes: [], truncated: false, totalCount: 0 };
      }, { replace: true });
    }
    let delegatedOrigin: ProcessOrigin | undefined;
    const ownerPrincipal: RequestPrincipal = {
      principalId: 'local-owner',
      principalKind: 'user',
      credentialKind: 'local',
      actor: { class: 'owner', id: 'local-owner', scopes: 'all', via: 'local' },
      scopes: ['*'],
      scopeSet: new Set(['*']),
      roles: ['admin'],
      admin: true,
      authRevision: 1,
      transport: 'loopback',
    };
    const dispatcher = new DaemonControlPlaneHelper({
      gatewayMethods: catalog,
      userAuth: { revisionSource: { revision: () => 1 }, authenticateSession: () => null },
      controlPlaneGateway: new ControlPlaneGateway({ runtimeBus: new RuntimeEventBus() }),
      authToken: () => 'tok-local',
      trustProxyEnabled: () => false,
      host: '127.0.0.1',
      port: 3421,
      dispatchApiRoutes: async () => {
        delegatedOrigin = currentInvocationClientOrigin();
        return Response.json({ acknowledged: true, agentId: 'a-1', status: 'pending' }, { status: 202 });
      },
    } as unknown as DaemonControlPlaneContext);

    const handlerRes = await dispatcher.invokeGatewayMethodCall({
      authToken: 'tok-local',
      methodId: 'fleet.snapshot',
      body: {},
      principal: ownerPrincipal,
      context: {
        principalId: ownerPrincipal.principalId,
        principalKind: ownerPrincipal.principalKind,
        admin: true,
        scopes: ['*'],
        clientKind: 'tui',
        call: {
          project: '/tmp/proj-dispatch',
          clientOrigin: { program: 'goodvibes', pid: process.pid, host: localHost },
        },
      },
    });
    expect(handlerRes.ok).toBe(true);
    expect(handlerOrigin?.program).toBe('goodvibes');
    expect(handlerOrigin?.pid).toBe(process.pid);
    expect(handlerOrigin?.projectRoot).toBe('/tmp/proj-dispatch');

    const delegatedRes = await dispatcher.invokeGatewayMethodCall({
      authToken: 'tok-local',
      methodId: 'tasks.create',
      body: { task: 'run check', workingDirectory: '/tmp/proj-task' },
      principal: ownerPrincipal,
      context: {
        principalId: ownerPrincipal.principalId,
        principalKind: ownerPrincipal.principalKind,
        admin: true,
        scopes: ['*'],
        clientKind: 'tui',
        call: {
          clientOrigin: { program: 'goodvibes-agent', pid: process.pid, host: localHost },
        },
      },
    });
    expect(delegatedRes.status).toBe(202);
    expect(delegatedOrigin?.program).toBe('goodvibes-agent');
    expect(delegatedOrigin?.pid).toBe(process.pid);
    expect(delegatedOrigin?.projectRoot).toBe('/tmp/proj-task');

    // 2. Direct REST POST /task and POST /api/tasks/:id/retry stamp clientOrigin from headers + principalId.
    const spawnedRecords: Array<Record<string, unknown>> = [];
    const runtimeTasks = new Map<string, { kind: string; owner: string }>([
      ['task-retry-1', { kind: 'agent', owner: 'agent-orig' }],
    ]);
    const origAgentRecord = {
      id: 'agent-orig',
      status: 'failed',
      task: 'original task',
      tools: ['read'],
      startedAt: 1_000,
    };
    const restHandlers = createDaemonRuntimeSessionRouteHandlers({
      parseJsonBody: async (req: Request) => (await req.json()) as Record<string, unknown>,
      parseOptionalJsonBody: async () => null,
      recordApiResponse: (_req: Request, _path: string, res: Response) => res,
      requireAdmin: () => null,
      requestPrincipalId: () => 'principal-rest',
      requestTransport: () => 'loopback',
      trySpawnAgent: (input: { task: string }) => {
        const rec: Record<string, unknown> = {
          id: `agent-${spawnedRecords.length + 1}`,
          status: 'pending',
          task: input.task,
          tools: ['read'],
          startedAt: Date.now(),
        };
        spawnedRecords.push(rec);
        return rec as never;
      },
      agentManager: {
        getStatus: (id: string) => (id === 'agent-orig' ? origAgentRecord : null),
        cancel: () => {},
      },
      runtimeStore: { getState: () => ({ tasks: { tasks: runtimeTasks } }) },
      runtimeDispatch: {
        canRetryRuntimeTask: () => true,
        transitionRuntimeTask: (taskId: string, _status: string, patch: Record<string, unknown>) => {
          const cur = runtimeTasks.get(taskId);
          if (cur && typeof patch['owner'] === 'string') {
            runtimeTasks.set(taskId, { ...cur, owner: patch['owner'] });
          }
        },
      },
    } as unknown as DaemonRuntimeRouteContext);

    const postTaskReq = new Request('http://127.0.0.1:3421/task', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [CALL_CLIENT_PROGRAM_HEADER]: 'goodvibes-cli',
        [CALL_CLIENT_PID_HEADER]: String(process.pid),
        [CALL_CLIENT_HOST_HEADER]: localHost,
      },
      body: JSON.stringify({ task: 'direct rest task', workingDirectory: '/tmp/direct-proj' }),
    });
    const postTaskRes = await restHandlers.postTask(postTaskReq);
    expect(postTaskRes.status).toBe(202);
    expect(spawnedRecords[0]?.['clientOrigin']).toEqual({
      host: localHost,
      program: 'goodvibes-cli',
      pid: process.pid,
      principal: 'principal-rest',
      projectRoot: '/tmp/direct-proj',
    });

    const retryReq = new Request('http://127.0.0.1:3421/api/tasks/task-retry-1/retry', {
      method: 'POST',
      headers: {
        [CALL_CLIENT_PROGRAM_HEADER]: 'goodvibes-retry',
        [CALL_CLIENT_PID_HEADER]: String(process.pid),
        [CALL_CLIENT_HOST_HEADER]: localHost,
      },
    });
    const retryRes = await restHandlers.runtimeTaskAction('task-retry-1', 'retry', retryReq);
    expect(retryRes.status).toBe(200);
    expect(spawnedRecords[1]?.['clientOrigin']).toEqual({
      host: localHost,
      program: 'goodvibes-retry',
      pid: process.pid,
      principal: 'principal-rest',
    });

    // 3. deliverSession wraps runtime.submit(...) in withInvocationClientOrigin(live.record.clientOrigin, ...).
    let turnOrigin: ProcessOrigin | undefined;
    const hostedOrigin: ProcessOrigin = { host: localHost, program: 'goodvibes', pid: process.pid, detached: true };
    const fakeLive = {
      record: {
        id: 'hs-turn-1',
        workspaceRoot: '/tmp/hs',
        title: 't',
        status: 'idle' as const,
        detachPolicy: 'survive' as const,
        effectiveDetachPolicy: 'survive' as const,
        attachedClients: [],
        createdAt: 1,
        updatedAt: 1,
        turnCount: 0,
        messageCount: 0,
        restoredFromDisk: false,
        clientOrigin: hostedOrigin,
        contractIds: [],
        permissionMode: 'balanced' as const,
      },
      runtime: {
        conversation: { getMessageCount: () => 2, toJSON: () => ({}) },
        submit: async () => {
          turnOrigin = currentInvocationClientOrigin();
        },
      },
      initialization: null,
      composition: null,
      parking: null,
      termination: null,
    };
    await deliverSession(
      {
        disposed: false,
        sessions: new Map([['hs-turn-1', fakeLive]]),
        now: () => 2,
        options: { store: { save: async () => {} } },
      } as unknown as HostedSessionManagerState,
      'hs-turn-1',
      'hello hosted',
    );
    expect(turnOrigin).toEqual(hostedOrigin);

    // 4. fleet.snapshot projects detached: true for survive-policy hosted sessions.
    const snapHandler = createFleetSnapshotHandler(
      {
        query: () => ({
          capturedAt: 10,
          nodes: [
            makeNode({
              id: 'agent:survive-1',
              kind: 'agent',
              sessionRef: { sessionId: 'hs-survive-1', agentId: 'agent:survive-1' },
              origin: { host: localHost, program: 'goodvibes', pid: process.pid },
            }),
          ],
        }),
      },
      () => ({ host: localHost, pid: process.pid, version: '3.10.0', startedAt: 1 }),
      (sid) => sid === 'hs-survive-1',
    );
    const snapOut = (await snapHandler({ query: {}, body: {}, context: { admin: true } })) as { nodes: readonly ProcessNode[] };
    expect(snapOut.nodes[0]?.origin?.detached).toBe(true);

    // 5. Percent-encoded x-goodvibes-client-program up to 3x raw length succeeds when decoded <= 64, fails when decoded > 64.
    const program64 = 'a/'.repeat(32); // 64 chars decoded; encoded has 32 * 4 = 128 chars (> 64, <= 192)
    const encoded64Req = new Request('http://127.0.0.1:3421/task', {
      headers: { [CALL_CLIENT_PROGRAM_HEADER]: encodeURIComponent(program64) },
    });
    expect(readClientOriginHeaders(encoded64Req)?.program).toBe(program64);
    const encoded65Req = new Request('http://127.0.0.1:3421/task', {
      headers: { [CALL_CLIENT_PROGRAM_HEADER]: encodeURIComponent(`${program64}z`) },
    });
    expect(readClientOriginHeaders(encoded65Req)?.program).toBeUndefined();

    // 6. fleet.clean explicitly rejects non-boolean dryRun / includeDetached with 400 INVALID_ARGUMENT.
    const cleanHandler = createFleetCleanHandler(
      { query: () => ({ capturedAt: 100, nodes: [] }), kill: () => [] },
      { daemonInfo: () => ({ host: localHost, pid: process.pid, version: '3.10.0', startedAt: 1 }) },
    );
    expect(() => cleanHandler({
      body: { dryRun: 'true' },
      context: { admin: true, principalId: 'local-owner' },
    })).toThrow(/Invalid dryRun/);
    expect(() => cleanHandler({
      body: { includeDetached: 'yes' },
      context: { admin: true, principalId: 'local-owner' },
    })).toThrow(/Invalid includeDetached/);

    // 7. status-command.ts summarizeFleetJobs aligns with fleet.clean (killable, detached ancestor, protected descendant).
    const statusModulePath = join(import.meta.dir, '../../../products/daemon/src/daemon/status-command.ts');
    const statusMod: unknown = await import(statusModulePath);
    const { runStatusCommand } = statusMod as {
      runStatusCommand: (input: {
        configManager: { get: (key: string) => unknown };
        daemonHomeDir: string;
        controlPlaneConfigDir: string;
        fetchImpl: (url: string, init?: RequestInit) => Promise<Response>;
        readToken: () => string;
        flags: { host: undefined; port: undefined; token: undefined; json: boolean };
      }) => Promise<{ exitCode: number; lines: readonly string[] }>;
    };
    const statusRes = await runStatusCommand({
      configManager: { get: (k: string) => (k === 'controlPlane.host' ? '127.0.0.1' : k === 'controlPlane.port' ? 3421 : undefined) },
      daemonHomeDir: '/tmp/no-home',
      controlPlaneConfigDir: '/tmp/no-cp',
      readToken: () => 'tok',
      flags: { host: undefined, port: undefined, token: undefined, json: true },
      fetchImpl: async (url: string) => {
        if (url.endsWith('/status')) return new Response(JSON.stringify({ status: 'running', version: '3.10.0' }), { status: 200 });
        if (url.endsWith('/api/health')) return new Response(JSON.stringify({ overall: 'healthy' }), { status: 200 });
        if (url.endsWith('/api/channels/status')) return new Response(JSON.stringify({ channels: [] }), { status: 200 });
        if (url.endsWith('/api/cluster/status')) return new Response(JSON.stringify({ ok: true, data: { membership: 'no-group' } }), { status: 200 });
        if (url.includes('sessions.hosted.list')) return new Response(JSON.stringify({ sessions: [] }), { status: 200 });
        if (url.includes('fleet.snapshot')) {
          return new Response(JSON.stringify({
            capturedAt: 100,
            daemon: { host: localHost, pid: process.pid, version: '3.10.0', startedAt: 1 },
            nodes: [
              // Non-killable stalled & dead-origin node -> must NOT count as hung or orphaned
              makeNode({ id: 'non-killable', kind: 'agent', state: 'stalled', capabilities: { interruptible: false, killable: false, pausable: false, resumable: false, steerable: false }, origin: { host: localHost, pid: deadPid, alive: false } }),
              // Detached parent + stalled/orphaned child -> child inherits detached ancestor protection
              makeNode({ id: 'det-parent', kind: 'agent', state: 'thinking', origin: { host: localHost, pid: deadPid, alive: false, detached: true } }),
              makeNode({ id: 'det-child', kind: 'agent', parentId: 'det-parent', state: 'stalled', origin: { host: localHost, pid: deadPid, alive: false } }),
              // Stalled/orphaned parent with awaiting-approval child -> must NOT count parent as hung/orphaned
              makeNode({ id: 'parent-approval', kind: 'contract', state: 'stalled', origin: { host: localHost, pid: deadPid, alive: false } }),
              makeNode({ id: 'child-approval', kind: 'agent', parentId: 'parent-approval', state: 'awaiting-approval', needsAttention: { reason: 'approval', detail: 'exec' } }),
              // Truly cleanable hung + orphaned killable node -> counts as 1 hung, 1 orphaned
              makeNode({ id: 'truly-stale', kind: 'agent', state: 'stalled', origin: { host: localHost, pid: deadPid, alive: false } }),
            ],
          }), { status: 200 });
        }
        return new Response(JSON.stringify({ error: 'not found' }), { status: 404 });
      },
    });
    expect(statusRes.exitCode).toBe(0);
    const parsedStatus = JSON.parse(statusRes.lines.join('\n')) as { data: { jobs: { running: number; hung: number; orphaned: number; total: number } } };
    expect(parsedStatus.data.jobs).toEqual({ running: 6, hung: 1, orphaned: 1, total: 6 });
  });

  test('R3 Track B: direct HTTP origin fails closed without verified transport, router-route-families stamps processIdentity, fleet.clean honors { orphaned: false } / { hung: false }, and ProcessRegistry.steer wakes failed agents without messageBus', async () => {
    const localHost = hostname();
    const deadPid = findNonexistentPid();

    // 1. Direct HTTP routes WITHOUT requestOrigin/requestTransport MUST fail closed:
    //    never trust req.url hostname (`127.0.0.1` or `127.evil.com`), always clear pid when host !== localHost,
    //    and validate x-goodvibes-client through the strict safe-program check.
    const unverifiedSpawned: Array<Record<string, unknown>> = [];
    const unverifiedHandlers = createDaemonRuntimeSessionRouteHandlers({
      parseJsonBody: async (req: Request) => (await req.json()) as Record<string, unknown>,
      parseOptionalJsonBody: async () => null,
      recordApiResponse: (_req: Request, _path: string, res: Response) => res,
      requireAdmin: () => null,
      requestPrincipalId: () => 'principal-remote',
      trySpawnAgent: (input: { task: string }) => {
        const rec: Record<string, unknown> = {
          id: `unverified-${unverifiedSpawned.length + 1}`,
          status: 'pending',
          task: input.task,
          tools: ['read'],
          startedAt: 1_000,
        };
        unverifiedSpawned.push(rec);
        return rec as never;
      },
    } as unknown as DaemonRuntimeRouteContext);

    const spoofedLoopbackUrlReq = new Request('http://127.evil.com/task', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goodvibes-client': 'bad;client with spaces',
        [CALL_CLIENT_PID_HEADER]: String(process.pid),
        [CALL_CLIENT_HOST_HEADER]: localHost,
      },
      body: JSON.stringify({ task: 'spoofed host header' }),
    });
    expect((await unverifiedHandlers.postTask(spoofedLoopbackUrlReq)).status).toBe(202);
    expect(unverifiedSpawned[0]?.['clientOrigin']).toEqual({
      principal: 'principal-remote',
    });

    // Even with requestTransport === 'loopback', if host !== localHost then pid MUST be cleared.
    const loopbackMismatchSpawned: Array<Record<string, unknown>> = [];
    const loopbackMismatchHandlers = createDaemonRuntimeSessionRouteHandlers({
      parseJsonBody: async (req: Request) => (await req.json()) as Record<string, unknown>,
      parseOptionalJsonBody: async () => null,
      recordApiResponse: (_req: Request, _path: string, res: Response) => res,
      requireAdmin: () => null,
      requestTransport: () => 'loopback',
      trySpawnAgent: (input: { task: string }) => {
        const rec: Record<string, unknown> = {
          id: `mismatch-${loopbackMismatchSpawned.length + 1}`,
          status: 'pending',
          task: input.task,
          tools: ['read'],
          startedAt: 1_000,
        };
        loopbackMismatchSpawned.push(rec);
        return rec as never;
      },
    } as unknown as DaemonRuntimeRouteContext);
    const mismatchHostReq = new Request('http://127.0.0.1/task', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goodvibes-client': 'Web',
        [CALL_CLIENT_PID_HEADER]: String(process.pid),
        [CALL_CLIENT_HOST_HEADER]: 'other-box.local',
      },
      body: JSON.stringify({ task: 'remote host over loopback tunnel' }),
    });
    expect((await loopbackMismatchHandlers.postTask(mismatchHostReq)).status).toBe(202);
    expect(loopbackMismatchSpawned[0]?.['clientOrigin']).toEqual({
      host: 'other-box.local',
      program: 'webui',
    });

    // 2. buildRouterRouteFamilies supplies verified requestOrigin using admission.principalOf(req)?.transport,
    //    kernel-verified call.process, and Linux processIdentity.
    let activePrincipal: RequestPrincipal | null = null;
    const families = buildRouterRouteFamilies({
      context: {
        authToken: () => null,
        controlPlaneGateway: {} as never,
        extractAuthToken: () => '',
        gatewayMethods: {} as never,
        invokeGatewayMethodCall: async () => ({ status: 200, ok: true, body: {} }),
        requireAdmin: () => null,
        requireAuthenticatedSession: () => null,
        channelPlugins: {} as never,
        integrationHelpers: {} as never,
        memoryEmbeddingRegistry: {} as never,
        memoryRegistry: {} as never,
        providerRegistry: {} as never,
        userAuth: {} as never,
        configManager: { getHomeDirectory: () => '/tmp' } as never,
        channelPolicy: {} as never,
        surfaceRegistry: {} as never,
        approvalBroker: {} as never,
        secretsManager: null,
        platformServiceManager: {} as never,
        routeBindings: { start: async () => {}, getBinding: () => undefined } as never,
        watcherRegistry: {} as never,
        sessionBroker: {} as never,
        agentManager: { getStatus: () => null, cancel: () => {} } as never,
        automationManager: { listJobs: () => [], defaultTimezone: () => 'UTC' } as never,
        trySpawnAgent: () => { throw new Error('unused'); },
        queueSurfaceReplyFromBinding: () => {},
        completeSurfaceReplyFromSurface: async () => false,
        surfaceDeliveryEnabled: () => false,
        syncSpawnedAgentTask: () => {},
        syncFinishedAgentTask: () => {},
        runtimeStore: null,
        runtimeDispatch: null,
        remoteManager: {} as never,
        knowledgeService: null,
        knowledgeGraphqlService: null,
        mediaService: null,
      } as unknown as DaemonHttpRouterContext,
      admission: {
        principalOf: () => activePrincipal,
        projectNamerOfRequest: () => ({ ownersProgram: true }),
        mayReadSession: () => true,
        streamAuthority: () => ({}),
      } as unknown as RouterAdmission,
      telemetryApi: null,
      settingsPrecondition: undefined,
      getStatusProviders: () => ({}) as never,
      getClusterGroupVerbs: () => null,
      getServingPosture: () => ({}) as never,
      getConfigValue: () => false,
      parseJsonBody: async () => ({}),
      parseOptionalJsonBody: async () => null,
      parseJsonText: () => ({}),
      recordApiResponse: (_req, _path, res) => res,
      handleLogin: async () => new Response('ok'),
      ownDispatcher: async () => null,
    });
    const requestOrigin = (families.runtime as unknown as {
      readonly requestOrigin: (req: Request, extra?: { projectRoot?: string; sessionId?: string }) => ProcessOrigin | undefined;
    }).requestOrigin;

    // Loopback principal captures Linux processIdentity for local PID.
    activePrincipal = {
      principalId: 'local-owner',
      principalKind: 'user',
      credentialKind: 'local',
      admin: true,
      scopes: ['*'],
      scopeSet: new Set(['*']),
      roles: ['admin'],
      authRevision: 1,
      actor: { class: 'owner', id: 'local-owner', scopes: 'all', via: 'local' },
      transport: 'loopback',
    };
    const loopbackReq = new Request('http://127.0.0.1:3421/task', {
      headers: {
        [CALL_CLIENT_PROGRAM_HEADER]: 'goodvibes-cli',
        [CALL_CLIENT_PID_HEADER]: String(process.pid),
        [CALL_CLIENT_HOST_HEADER]: localHost,
      },
    });
    const verifiedLoopback = requestOrigin(loopbackReq, { projectRoot: '/tmp/proj-a', sessionId: 'sess-a' });
    expect(verifiedLoopback?.host).toBe(localHost);
    expect(verifiedLoopback?.pid).toBe(process.pid);
    expect(verifiedLoopback?.processIdentity).toBe(processIdentity(process.pid));
    expect(verifiedLoopback?.projectRoot).toBe('/tmp/proj-a');
    expect(verifiedLoopback?.sessionId).toBe('sess-a');

    // Remote TLS principal with spoofed `http://127.0.0.1` URL and spoofed localHost/pid drops host, pid, processIdentity!
    activePrincipal = { ...activePrincipal, transport: 'tls' };
    const remoteSpoofReq = new Request('http://127.0.0.1:3421/task', {
      headers: {
        [CALL_CLIENT_PROGRAM_HEADER]: 'goodvibes-remote',
        [CALL_CLIENT_PID_HEADER]: String(process.pid),
        [CALL_CLIENT_HOST_HEADER]: localHost,
      },
    });
    const verifiedRemote = requestOrigin(remoteSpoofReq);
    expect(verifiedRemote?.host).toBeUndefined();
    expect(verifiedRemote?.pid).toBeUndefined();
    expect(verifiedRemote?.processIdentity).toBeUndefined();
    expect(verifiedRemote?.program).toBe('goodvibes-remote');

    // Kernel-verified call.process beats spoofed headers.
    const verifiedProcReq = new Request('http://127.0.0.1:3421/task', {
      headers: {
        [CALL_CLIENT_PID_HEADER]: '99999',
        [CALL_CLIENT_HOST_HEADER]: 'fake.example',
      },
    });
    bindProgramRegistration(verifiedProcReq, 'reg-1');
    bindProgramProcess(verifiedProcReq, `${process.pid}:77777`);
    const verifiedKernel = requestOrigin(verifiedProcReq);
    expect(verifiedKernel?.pid).toBe(process.pid);
    expect(verifiedKernel?.processIdentity).toBe(`${process.pid}:77777`);
    expect(verifiedKernel?.host).toBe(localHost);

    // 3. fleet.clean honors `{ orphaned: false }` (still cleans hung) and `{ hung: false }` (still cleans orphaned).
    const orphanNode: ProcessNode = {
      id: 'agent-orphan-only',
      kind: 'agent',
      label: 'Orphan only',
      serves: 'you',
      state: 'thinking',
      startedAt: 100,
      elapsedMs: 1_000,
      costState: 'unpriced',
      capabilities: { interruptible: true, killable: true, pausable: false, resumable: false, steerable: false },
      origin: { host: localHost, pid: deadPid, principal: 'local-owner' },
    };
    const hungNode: ProcessNode = {
      id: 'agent-hung-only',
      kind: 'agent',
      label: 'Hung only',
      serves: 'you',
      state: 'stalled',
      startedAt: 100,
      elapsedMs: 500_000,
      costState: 'unpriced',
      stall: { since: 100, quietForMs: 500_000 },
      capabilities: { interruptible: true, killable: true, pausable: false, resumable: false, steerable: false },
      origin: { host: localHost, pid: process.pid, principal: 'local-owner' },
    };
    const cleanBothHandler = createFleetCleanHandler(
      {
        query: () => ({ capturedAt: 500_000, nodes: [orphanNode, hungNode] }),
        kill: (id) => [id],
      },
      { daemonInfo: () => ({ host: localHost, pid: process.pid, version: '3.10.0', startedAt: 1 }) },
    );

    const onlyHungRes = (await cleanBothHandler({
      body: { dryRun: true, orphaned: false },
      context: { admin: true, principalId: 'local-owner' },
    })) as FleetCleanResult;
    expect(onlyHungRes.matched.map((m) => m.id)).toEqual(['agent-hung-only']);

    const onlyOrphanRes = (await cleanBothHandler({
      body: { dryRun: true, hung: false },
      context: { admin: true, principalId: 'local-owner' },
    })) as FleetCleanResult;
    expect(onlyOrphanRes.matched.map((m) => m.id)).toEqual(['agent-orphan-only']);

    const neitherRes = (await cleanBothHandler({
      body: { dryRun: true, orphaned: false, hung: false },
      context: { admin: true, principalId: 'local-owner' },
    })) as FleetCleanResult;
    expect(neitherRes.matched).toEqual([]);

    // 4. ProcessRegistry.steer wakes a failed agent via wakeWithSteer even when NO messageBus is configured.
    const wokenTexts: Array<{ id: string; text: string }> = [];
    const failedAgent = makeAgentRecord({ id: 'agent-failed-wakeable', status: 'failed' });
    const runningAgent = makeAgentRecord({ id: 'agent-running-nobus', status: 'running' });
    const noBusRegistry = createProcessRegistry({
      agentManager: {
        list: () => [failedAgent, runningAgent],
        cancel: () => false,
        wakeWithSteer: (id, text) => {
          wokenTexts.push({ id, text });
          return { woke: true, reason: 'restarted' };
        },
      },
      processManager: { list: () => [], stop: () => false, getStatus: () => undefined },
      watcherRegistry: { list: () => [], stopWatcher: () => null },
      workflow: {
        workflowManager: { list: () => [], cancel: () => false },
        hookActions: { list: () => [], remove: () => false, disable: () => false, enable: () => false },
        scheduleManager: { list: () => [], remove: () => false, disable: () => false, enable: () => false },
      },
      runtimeBus: new RuntimeEventBus(),
      now: () => 5_000,
      timers: { setInterval: () => 1, clearInterval: () => {} },
    });
    try {
      const wakeOutcome = noBusRegistry.steer('agent-failed-wakeable', 'resume please');
      expect(wakeOutcome.queued).toBe(true);
      if (wakeOutcome.queued === true) expect(wakeOutcome.woke).toBe(true);
      expect(wokenTexts).toEqual([{ id: 'agent-failed-wakeable', text: 'resume please' }]);

      // Control: live agent without messageBus still honestly refuses.
      expect(noBusRegistry.steer('agent-running-nobus', 'steer live')).toEqual({
        queued: false,
        reason: 'steering is unavailable: no message bus configured',
      });
    } finally {
      noBusRegistry.dispose();
    }
  });

  test('R8 Track B: fleet.clean protects children of NEVER_AUTO_CLEAN_KINDS ancestors unless includeDetached is true', async () => {
    const localHost = hostname();
    const deadPid = findNonexistentPid();

    const standingSchedule: ProcessNode = {
      id: 'schedule:nightly',
      kind: 'schedule',
      label: 'Nightly schedule',
      serves: 'you',
      state: 'idle',
      startedAt: 100,
      elapsedMs: 1_000,
      costState: 'unpriced',
      capabilities: { interruptible: false, killable: true, pausable: false, resumable: false, steerable: false },
      origin: { host: localHost, pid: deadPid, principal: 'local-owner' },
    };
    const childOfSchedule: ProcessNode = {
      id: 'agent-under-schedule',
      parentId: 'schedule:nightly',
      kind: 'agent',
      label: 'Scheduled worker without detached flag',
      serves: 'you',
      state: 'thinking',
      startedAt: 100,
      elapsedMs: 1_000,
      costState: 'unpriced',
      capabilities: { interruptible: true, killable: true, pausable: false, resumable: false, steerable: false },
      origin: { host: localHost, pid: deadPid, principal: 'local-owner' },
    };
    const plainOrphan: ProcessNode = {
      id: 'agent-plain-orphan',
      kind: 'agent',
      label: 'Ordinary orphan',
      serves: 'you',
      state: 'thinking',
      startedAt: 100,
      elapsedMs: 1_000,
      costState: 'unpriced',
      capabilities: { interruptible: true, killable: true, pausable: false, resumable: false, steerable: false },
      origin: { host: localHost, pid: deadPid, principal: 'local-owner' },
    };

    const killed: string[] = [];
    const handler = createFleetCleanHandler(
      {
        query: () => ({ capturedAt: 5_000, nodes: [standingSchedule, childOfSchedule, plainOrphan] }),
        kill: (id) => {
          killed.push(id);
          return [id];
        },
      },
      { daemonInfo: () => ({ host: localHost, pid: process.pid, version: '3.10.0', startedAt: 1 }) },
    );

    // Default clean protects both the standing schedule AND its child agent, while cleaning the ordinary orphan.
    const defaultClean = (await handler({
      body: { dryRun: false, orphaned: true },
      context: { admin: true, principalId: 'local-owner' },
    })) as FleetCleanResult;
    expect(defaultClean.matched.map((m) => m.id)).toEqual(['agent-plain-orphan']);
    expect(killed).toEqual(['agent-plain-orphan']);

    // includeDetached: true reveals the child agent while still NEVER matching the schedule node itself.
    const withDetached = (await handler({
      body: { dryRun: true, orphaned: true, includeDetached: true },
      context: { admin: true, principalId: 'local-owner' },
    })) as FleetCleanResult;
    expect(withDetached.matched.map((m) => m.id).sort()).toEqual(['agent-plain-orphan', 'agent-under-schedule']);
  });
});
