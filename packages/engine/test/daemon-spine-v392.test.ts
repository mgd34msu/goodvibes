import { describe, expect, test } from 'bun:test';
import { choiceAnswer, fakePort, noulAnswer } from '@goodvibes/judgment/testing';
import { installJudgmentPort } from '@goodvibes/engine/errors';
import { AgentMessageBus } from '../platform/src/platform/agents/message-bus.js';
import { createEscalations } from '../platform/src/platform/contract/escalation.js';
import { liveContractStatusLine } from '../platform/src/platform/contract/live-progress.js';
import { summarizeContract } from '../platform/src/platform/contract/operator-service.js';
import { planContract, shapeContract, type ContractPlannerDeps } from '../platform/src/platform/contract/planner.js';
import { ContractRun } from '../platform/src/platform/contract/run-context.js';
import { ownerProgress } from '../platform/src/platform/contract/runner-types.js';
import { serializeContract, storedContractForm } from '../platform/src/platform/contract/store-serialization.js';
import { CURRENT_CONTRACT_SCHEMA_VERSION, type Contract, type ContractView } from '../platform/src/platform/contract/types.js';
import { eventSubjectsOf } from '../platform/src/platform/control-plane/event-reach.js';
import { GatewayMethodCatalog } from '../platform/src/platform/control-plane/method-catalog.js';
import { createFleetSnapshotHandler } from '../platform/src/platform/control-plane/routes/fleet.js';
import { FLEET_STEER_MAX_TEXT_LENGTH, registerFleetControlGatewayMethods } from '../platform/src/platform/control-plane/routes/fleet-control.js';
import { GatewayVerbError } from '../platform/src/platform/control-plane/routes/gateway-verb-error.js';
import { registerWorkGatewayMethods, type WorkItemView } from '../platform/src/platform/control-plane/routes/work.js';
import { projectIdentityOf } from '../platform/src/platform/workspace/project-identity.js';
import type { ConversationMessageSnapshot } from '../platform/src/platform/core/conversation.js';
import { emptyWorkItemUsage } from '../platform/src/platform/orchestration/types.js';
import { RuntimeEventBus } from '../platform/src/platform/runtime/events/index.js';
import { attachFleetEmitBridge, createProcessRegistry } from '../platform/src/platform/runtime/fleet/index.js';
import type { ObservedAgentRow } from '../platform/src/platform/runtime/fleet/observed/source.js';
import { startDelegatedAgentWork } from '../platform/src/platform/tools/agent/manager-delegated-work.js';
import type { AgentRecord } from '../platform/src/platform/tools/agent/record.js';
import type { DelegatedWorkUpdate } from '../platform/src/platform/tools/agent/work-delegation.js';

function makeContract(overrides: Partial<Contract> = {}): Contract {
  return {
    id: 'ctr-12345678',
    schemaVersion: CURRENT_CONTRACT_SCHEMA_VERSION,
    sessionId: 'sess-1',
    origin: 'agent-tool',
    ask: 'Audit auth module and add unit tests',
    ownerAgentId: 'owner-1',
    projectRoot: '/tmp/gv-project',
    isolation: 'shared',
    goal: 'Audit auth module and add unit tests',
    criteria: [
      { id: 'c1', text: 'Audit auth module', origin: 'stated', quote: 'Audit auth module', serves: [], disposition: 'judged', status: 'unread', readings: [] },
    ],
    groups: [],
    units: [],
    status: 'queued',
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
    ...overrides,
  } as AgentRecord;
}

function invokeCatalog(catalog: GatewayMethodCatalog, method: string, params: Record<string, unknown> = {}) {
  const nativeSnapshot = {
    kind: 'local' as const,
    tokenId: 'tok-local',
    principalId: 'local-owner',
    authorityId: 'local-owner',
    authorityRevision: 'tok-local',
    scopes: ['read:work-ledger', 'write:fleet'],
  };
  return catalog.invoke(method, {
    query: {},
    body: params,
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
      scopes: ['read:work-ledger', 'write:fleet'],
      transport: 'loopback',
      clientKind: 'tui',
    },
  });
}

function createEmptyRegistryDeps(runtimeBus: RuntimeEventBus, now: () => number, agents: AgentRecord[], messageBus?: AgentMessageBus, observed?: readonly ObservedAgentRow[]) {
  let intervalCb: (() => void) | null = null;
  const timers = {
    setInterval(cb: () => void) {
      intervalCb = cb;
      return 1;
    },
    clearInterval() {
      intervalCb = null;
    },
  };
  const registry = createProcessRegistry({
    agentManager: {
      list: () => [...agents],
      cancel: (id, kind) => {
        const record = agents.find((a) => a.id === id);
        if (!record || record.status !== 'running') return false;
        record.status = 'cancelled';
        record.terminationKind = kind ?? 'kill';
        record.completedAt = now();
        return true;
      },
    },
    processManager: { list: () => [], stop: () => false, getStatus: () => undefined },
    watcherRegistry: { list: () => [], stopWatcher: () => null },
    workflow: {
      workflowManager: { list: () => [], cancel: () => false },
      hookActions: { list: () => [], remove: () => false, disable: () => false, enable: () => false },
      scheduleManager: { list: () => [], remove: () => false, disable: () => false, enable: () => false },
    },
    ...(messageBus ? { messageBus } : {}),
    ...(observed ? { observedAgents: { list: () => [...observed], steer: () => ({ queued: false, reason: 'no tmux' }) } } : {}),
    runtimeBus,
    now,
    timers,
  });
  return { registry, fireTick: () => intervalCb?.() };
}

describe('v3.9.2 daemon spine proofs', () => {
  test('planner emits real planningPhase transitions, liveContractStatusLine surfaces planning & finalizing phases, and storedContractForm strips planningPhase', async () => {
    const phases: Array<string | undefined> = [];
    const contract = makeContract();

    // Register a deterministic fake Jev port for shaping + plan checks.
    const previousPort = installJudgmentPort(fakePort((name, question) => {
      if (question.type === 'choice') {
        const pick = 'research' in question.criteria
          ? 'research'
          : 'supported' in question.criteria
            ? 'supported'
            : Object.keys(question.criteria)[0]!;
        return choiceAnswer(question, pick, 0.95);
      }
      if (name === 'checkable' || name === 'supported' || name === 'grounded' || name === 'faithful' || name === 'entails') {
        return noulAnswer(0.95);
      }
      return noulAnswer(0.05);
    }).port);

    const validPlanJson = JSON.stringify({
      goal: 'Audit auth module and add unit tests',
      criteria: [{ id: 'c1', text: 'Audit auth module', quote: 'Audit auth module' }],
      groups: [{
        id: 'g1',
        kind: 'work',
        title: 'Audit auth',
        goal: 'Audit auth module',
        dependsOn: [],
        criteria: [{ id: 'g1.c1', text: 'Auth audit complete', serves: ['c1'] }],
        units: [{
          id: 'u1',
          title: 'Inspect auth module',
          goal: 'Audit auth module',
          role: 'research',
          brief: 'Read auth files and report findings.',
          dependsOn: [],
          files: ['src/auth.ts'],
          attempts: 1,
          criteria: [{
            id: 'u1.c1',
            text: 'Auth findings reported',
            serves: ['c1'],
            contribution: { kind: 'outcome', reason: 'Delivers audit', verification: 'Report cites src/auth.ts' },
          }],
        }],
      }],
    });

    let plannerAttempts = 0;
    try {
      const deps: ContractPlannerDeps = {
        decompositionRunner: {
          run: async () => {
            plannerAttempts += 1;
            if (plannerAttempts === 1) {
              // First attempt returns invalid JSON so a repair attempt runs with problem codes.
              return { status: 'completed' as const, output: 'not valid plan json', agentId: 'planner-1', elapsedMs: 10 };
            }
            return { status: 'completed' as const, output: `\`\`\`json\n${validPlanJson}\n\`\`\``, agentId: 'planner-2', elapsedMs: 12 };
          },
        },
        routeSelector: async () => ({ model: 'gpt-6.2-sol', provider: 'openai', reason: 'planner pick' }),
        configManager: { get: () => undefined, getCategory: () => ({}) } as unknown as ContractPlannerDeps['configManager'],
        emit: () => {},
        repositoryMap: async () => 'src/auth.ts',
        onPlanningPhaseChanged: (phase: string | undefined) => { phases.push(phase); },
        now: () => 5_000,
      };

      const shaped = await shapeContract(contract, deps);
      expect(shaped.kind).toBe('shaped');
      const planned = await planContract(contract, deps);
      expect(planned.kind).toBe('accepted');

      expect(phases).toContain('Shaping request');
      expect(phases).toContain('Selecting planner model');
      expect(phases).toContain('Indexing repository');
      expect(phases).toContain('Planning (attempt 1 · gpt-6.2-sol)');
      expect(phases.some((p) => typeof p === 'string' && p.startsWith('Repairing plan (attempt 2 · gpt-6.2-sol:'))).toBe(true);
      expect(phases).toContain('Checking plan with Jev');
      // Cleared once plan is accepted.
      expect(phases[phases.length - 1]).toBeUndefined();
      expect(contract.planningPhase).toBeUndefined();
    } finally {
      installJudgmentPort(previousPort);
    }

    // liveContractStatusLine surfaces planningPhase when units are empty and finalizing phase when all units passed.
    expect(liveContractStatusLine({
      status: 'planning',
      statusLine: undefined,
      planningPhase: 'Planning (attempt 1 · gpt-6.2-sol)',
      units: [],
    })).toBe('Planning (attempt 1 · gpt-6.2-sol)');
    expect(liveContractStatusLine({
      status: 'judging',
      statusLine: undefined,
      planningPhase: 'Checking deliverables with Jev',
      units: [
        { id: 'u1', title: 'Step 1', brief: '', status: 'passed' } as never,
        { id: 'u2', title: 'Step 2', brief: '', status: 'passed' } as never,
      ],
    })).toBe('2/2 steps done · Checking deliverables with Jev');
    expect(liveContractStatusLine({
      status: 'planning',
      statusLine: 'Waiting for planner route',
      planningPhase: 'Selecting planner model',
      units: [],
    })).toBeUndefined();
    expect(liveContractStatusLine({
      status: 'passed',
      statusLine: undefined,
      planningPhase: 'Merging worktree',
      units: [],
    })).toBeUndefined();

    // ownerProgress falls back to planningPhase when statusLine is unset.
    const transientContract = makeContract({ status: 'planning', planningPhase: 'Indexing repository' });
    expect(ownerProgress(transientContract)).toBe('Indexing repository');

    // storedContractForm & serializeContract strip transient planningPhase completely.
    const stored = storedContractForm(transientContract);
    expect('planningPhase' in stored).toBe(false);
    const serialized = serializeContract(transientContract, 9_000);
    expect(serialized).not.toBeNull();
    expect(serialized!).not.toContain('planningPhase');
    expect(serialized!).not.toContain('Indexing repository');
  });

  test('work.list projects planningPhase, activeChildren (planner + units with telemetry & recentActivity), enriched steps, and planner statusLine', async () => {
    const planningContract: ContractView = makeContract({
      id: 'ctr-plan0001',
      status: 'planning',
      planningPhase: 'Planning (attempt 1 · gpt-6.2-sol)',
      plannerAgentIds: ['planner-1'],
      units: [],
    });
    const runningContract: ContractView = makeContract({
      id: 'ctr-run00001',
      status: 'running',
      units: [
        {
          id: 'u1',
          groupId: 'g1',
          title: 'Audit auth middleware',
          goal: 'Audit auth',
          brief: 'Audit auth middleware',
          role: 'research',
          dependsOn: [],
          files: ['src/auth.ts'],
          attempts: 1,
          criteria: [],
          status: 'running',
          agentIds: ['unit-agent-1'],
          activeAgentId: 'unit-agent-1',
          route: { model: 'claude-sonnet-4', provider: 'anthropic', reason: 'unit route' },
          checks: [],
          nudges: [],
          fixRounds: 0,
          freshAgents: 0,
          transportRetries: 0,
          touchedPaths: [],
          usage: emptyWorkItemUsage(),
          heardAt: 42_000,
        },
      ],
    });

    const plannerRecord = makeAgentRecord({
      id: 'planner-1',
      outsideContract: true, // intentionally no contractId, as real planners do
      model: 'gpt-6.2-sol',
      status: 'running',
      startedAt: 10_000,
      toolCallCount: 12,
      filesRead: 9,
      usage: { inputTokens: 6_400, outputTokens: 2_000, cacheReadTokens: 1_500, cacheWriteTokens: 0, llmCallCount: 3, turnCount: 3 },
      activeCall: { id: 'call-9', name: 'read', arguments: { path: 'src/auth.ts' } },
    });
    const plannerSnapshot: ConversationMessageSnapshot[] = [
      { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'find', arguments: { path: 'src' } }] },
      { role: 'tool', callId: 'c1', content: 'ok', toolName: 'find', outcome: 'ok' },
      { role: 'assistant', content: 'Reviewing module dependencies before drafting units.' },
    ];

    const unitRecord = makeAgentRecord({
      id: 'unit-agent-1',
      contractId: 'ctr-run00001',
      contractUnitId: 'u1',
      contractRole: 'unit',
      model: 'claude-sonnet-4',
      status: 'running',
      startedAt: 20_000,
      toolCallCount: 5,
      filesRead: 3,
      filesChanged: 1,
      usage: { inputTokens: 3_000, outputTokens: 900, cacheReadTokens: 400, cacheWriteTokens: 0, llmCallCount: 2, turnCount: 2 },
      progress: 'Inspecting token verification',
    });
    const unitSnapshot: ConversationMessageSnapshot[] = [
      { role: 'assistant', content: '', toolCalls: [{ id: 'uc1', name: 'read', arguments: { path: 'src/auth.ts' } }] },
      { role: 'tool', callId: 'uc1', content: 'ok', toolName: 'read', outcome: 'ok' },
    ];

    const catalog = new GatewayMethodCatalog();
    registerWorkGatewayMethods(catalog, {
      projectId: 'proj-1',
      reader: {
        projectId: 'proj-1',
        readSnapshot: async () => ({
          projectId: 'proj-1',
          works: [
            {
              work: { id: 'work-plan', title: 'Plan task', goal: 'Plan', criteria: ['Done'], source: null, revision: 1, criteriaRevision: 1, reportedState: 'in_progress', currentAttemptId: 'att-plan', createdAt: 10_000, updatedAt: 15_000 },
              attempt: { id: 'att-plan', workId: 'work-plan', predecessorId: null, ownerId: 'local-owner', revision: 1, state: 'active', report: null, blocker: null, createdAt: 10_000, updatedAt: 15_000 },
              verification: { state: 'unverified', reason: '' },
              attention: [],
            },
            {
              work: { id: 'work-run', title: 'Run task', goal: 'Run', criteria: ['Done'], source: null, revision: 1, criteriaRevision: 1, reportedState: 'in_progress', currentAttemptId: 'att-run', createdAt: 20_000, updatedAt: 42_000 },
              attempt: { id: 'att-run', workId: 'work-run', predecessorId: null, ownerId: 'local-owner', revision: 1, state: 'active', report: null, blocker: null, createdAt: 20_000, updatedAt: 42_000 },
              verification: { state: 'unverified', reason: '' },
              attention: [],
            },
          ],
          history: [],
        }) as unknown as Awaited<ReturnType<import('../platform/src/platform/workflow/work-ledger/index.js').WorkLedgerReadClient['readSnapshot']>>,
        history: async () => [],
        subscribe: () => () => {},
        dispose: () => {},
      },
      acquire: async () => ({
        statusByAttempt: (workId) => ({
          kind: 'execution',
          execution: { state: 'launch-claimed' } as never,
          contract: workId === 'work-plan' ? planningContract : runningContract,
          currentTarget: null,
          currentAttempt: true,
          recovery: 'available' as const,
          integration: { state: 'unavailable' as const, reason: 'recovery-required' as const },
        }),
      }),
      inspectAgent: (id) => {
        if (id === 'planner-1') return { record: plannerRecord, snapshot: plannerSnapshot };
        if (id === 'unit-agent-1') return { record: unitRecord, snapshot: unitSnapshot };
        return undefined;
      },
    });

    const result = await invokeCatalog(catalog, 'work.list') as { projectId: string; works: WorkItemView[] };
    const planItem = result.works.find((w) => w.id === 'work-plan')!;
    const runItem = result.works.find((w) => w.id === 'work-run')!;

    expect(planItem.run?.planningPhase).toBe('Planning (attempt 1 · gpt-6.2-sol)');
    expect(planItem.run?.statusLine).toBe('Planning (attempt 1 · gpt-6.2-sol · 12 tools · 8.4k tok)');
    expect(planItem.run?.activeChildren).toHaveLength(1);
    const plannerChild = planItem.run!.activeChildren![0]!;
    expect(plannerChild.id).toBe('planner-1');
    expect(plannerChild.role).toBe('planner');
    expect(plannerChild.toolCalls).toBe(12);
    expect(plannerChild.inputTokens).toBe(6_400);
    expect(plannerChild.outputTokens).toBe(2_000);
    expect(plannerChild.cacheReadTokens).toBe(1_500);
    expect(plannerChild.filesRead).toBe(9);
    expect(plannerChild.recentActivity?.length).toBeGreaterThanOrEqual(2);
    expect(planItem.run?.recentActivity?.length).toBeGreaterThanOrEqual(2);

    expect(runItem.run?.steps[0]?.agentId).toBe('unit-agent-1');
    expect(runItem.run?.steps[0]?.model).toBe('claude-sonnet-4');
    expect(runItem.run?.steps[0]?.activity).toBe('Inspecting token verification');
    expect(runItem.run?.lastActivityAt).toBe(42_000);
    expect(runItem.run?.activeChildren).toHaveLength(1);
    expect(runItem.run!.activeChildren![0]!.contractUnitId).toBe('u1');
    expect(runItem.run!.activeChildren![0]!.filesChanged).toBe(1);
    expect(runItem.run!.activeChildren![0]!.recentActivity?.length).toBe(1);
  });

  test('attachNativeFleetSource exposes per-project agents to snapshot, emit bridge, stop, and fleet.steer while refusing observed-external', async () => {
    const runtimeBus = new RuntimeEventBus();
    const mainBus = new AgentMessageBus();
    const projectBus = new AgentMessageBus();
    const mainAgents: AgentRecord[] = [makeAgentRecord({ id: 'main-agent-1', status: 'running', startedAt: 1_000 })];
    const projectAgents: AgentRecord[] = [makeAgentRecord({ id: 'native-proj-agent-1', status: 'running', startedAt: 2_000 })];
    projectBus.registerAgent({ agentId: 'native-proj-agent-1', role: 'engineer' });
    mainBus.registerAgent({ agentId: 'main-agent-1', role: 'engineer' });

    const observedRow: ObservedAgentRow = {
      pid: 98765,
      ppid: 1,
      args: 'claude --model sonnet',
      externalKind: 'claude-code',
      startedAt: 1_000,
      cwd: '/tmp/other',
      liveness: { state: 'active', cpuSeconds: 1.2, detail: 'CPU active' },
      steer: { kind: 'none', reason: 'no tmux pane' },
    };

    let currentNow = 3_000;
    const { registry, fireTick } = createEmptyRegistryDeps(runtimeBus, () => currentNow, mainAgents, mainBus, [observedRow]);
    const fleetEvents: string[] = [];
    const detachBridge = attachFleetEmitBridge({ registry, bus: runtimeBus });
    const unsubFleet = runtimeBus.onDomain('fleet', (env) => { fleetEvents.push(`${env.type}:${(env.payload as { nodeId?: string }).nodeId ?? ''}`); });

    // Seed initial snapshot before attaching project source.
    fireTick();
    expect(registry.getNode('native-proj-agent-1')).toBeNull();

    const detachProject = registry.attachNativeFleetSource!({
      id: 'proj-alpha',
      agentManager: {
        list: () => [...projectAgents],
        cancel: (id, kind) => {
          const record = projectAgents.find((a) => a.id === id);
          if (!record || record.status !== 'running') return false;
          record.status = 'cancelled';
          record.terminationKind = kind ?? 'kill';
          record.completedAt = currentNow;
          return true;
        },
      },
      messageBus: projectBus,
    });

    // Next tick sees the attached native agent and fires FLEET_NODE_STARTED on the fleet domain.
    fireTick();
    await Promise.resolve();
    expect(registry.query().nodes.some((n) => n.id === 'native-proj-agent-1')).toBe(true);
    expect(fleetEvents).toContain('FLEET_NODE_STARTED:native-proj-agent-1');

    // Register fleet control methods (including fleet.steer) and steer the per-project native agent.
    const catalog = new GatewayMethodCatalog();
    registerFleetControlGatewayMethods(catalog, registry);

    const steered = await invokeCatalog(catalog, 'fleet.steer', {
      id: 'native-proj-agent-1',
      text: 'Focus on token expiry edge cases',
    }) as { queued: boolean; messageId?: string };
    expect(steered.queued).toBe(true);
    expect(typeof steered.messageId).toBe('string');
    // Delivered onto the per-project bus, NOT the main bus!
    expect(projectBus.getMessages('native-proj-agent-1').map((m) => m.content)).toEqual(['Focus on token expiry edge cases']);
    expect(mainBus.getMessages('native-proj-agent-1')).toHaveLength(0);

    // Observed external agent is refused with 400 INVALID_ARGUMENT pointing to fleet.observed.steer.
    await expect(invokeCatalog(catalog, 'fleet.steer', {
      id: 'observed:98765',
      text: 'hello',
    })).rejects.toThrow(/fleet\.observed\.steer/);

    // Unknown node returns 404 FLEET_NODE_NOT_FOUND.
    await expect(invokeCatalog(catalog, 'fleet.steer', {
      id: 'does-not-exist',
      text: 'hello',
    })).rejects.toThrow(/No fleet node does-not-exist/);

    // fleet.stop routes kill cleanly to the per-project agent manager.
    const stopped = await invokeCatalog(catalog, 'fleet.stop', { id: 'native-proj-agent-1' }) as { affected: string[] };
    expect(stopped.affected).toEqual(['native-proj-agent-1']);
    expect(projectAgents[0]!.status).toBe('cancelled');

    // Detaching removes the per-project source cleanly.
    detachProject();
    expect(registry.getNode('native-proj-agent-1')).toBeNull();
    unsubFleet();
    detachBridge();
    registry.dispose();
  });

  test('delegated wrapper agent avoids false 20s stall while daemon children run, flips to awaiting-approval when waiting, and stalls when children stall or watchdog expires', async () => {
    const runtimeBus = new RuntimeEventBus();
    let currentNow = 10_000;
    const record = makeAgentRecord({
      id: 'wrapper-1',
      status: 'pending',
      startedAt: 10_000,
    });
    const { registry } = createEmptyRegistryDeps(runtimeBus, () => currentNow, [record]);

    let reportFn!: (update: DelegatedWorkUpdate) => void;
    const awaitingEvents: string[] = [];
    const unsubAgents = runtimeBus.onDomain('agents', (env) => {
      if (env.type === 'AGENT_AWAITING_MESSAGE') awaitingEvents.push(env.payload.agentId);
    });

    await startDelegatedAgentWork(record, new AbortController().signal, {
      runtimeBus,
      otherParty: undefined,
      workDelegation: {
        delegate: async (_rec, opts) => {
          reportFn = opts.report;
          return { workId: 'work-99', settled: new Promise<void>(() => {}), cancel: () => true };
        },
      },
    });

    // Daemon reports active running work with a healthy planner child.
    reportFn({
      kind: 'progress',
      line: 'Planning (attempt 1 · gpt-6.2-sol)',
      run: {
        workId: 'work-99',
        state: 'running',
        status: 'planning',
        lastActivityAt: 10_000,
        steps: [],
        activeChildren: [{ id: 'p1', label: 'Planner', role: 'planner', state: 'thinking', lastActivityAt: 10_000 }],
      },
    });

    // 45 seconds later (> 20s local stalledThresholdMs, < 120s watchdog): NOT falsely stalled!
    await Promise.resolve();
    currentNow = 55_000;
    expect(registry.getNode('wrapper-1')?.state).toBe('executing-tool');

    // Waiting on owner in Work -> emits AGENT_AWAITING_MESSAGE and flips immediately to awaiting-approval!
    reportFn({
      kind: 'progress',
      line: 'Waiting for your answer in Work',
      waiting: true,
      run: {
        workId: 'work-99',
        state: 'needs-you',
        status: 'awaiting-owner',
        lastActivityAt: 55_000,
        steps: [],
      },
    });
    await Promise.resolve();
    expect(awaitingEvents).toEqual(['wrapper-1']);
    expect(registry.getNode('wrapper-1')?.state).toBe('awaiting-approval');

    // Resume running, then daemon child itself becomes stalled -> wrapper truthfully flips to stalled!
    currentNow = 60_000;
    reportFn({
      kind: 'progress',
      line: 'Running step 1',
      waiting: false,
      run: {
        workId: 'work-99',
        state: 'running',
        status: 'running',
        lastActivityAt: 60_000,
        steps: [],
        activeChildren: [{ id: 'u1-a', label: 'Step 1', role: 'implement', state: 'stalled', lastActivityAt: 35_000 }],
      },
    });
    await Promise.resolve();
    expect(registry.getNode('wrapper-1')?.state).toBe('stalled');

    // Healthy child again, then zero daemon heartbeat for > 120s watchdog -> truthfully flips to stalled!
    reportFn({
      kind: 'progress',
      line: 'Running step 1',
      waiting: false,
      run: {
        workId: 'work-99',
        state: 'running',
        status: 'running',
        lastActivityAt: 60_000,
        steps: [],
        activeChildren: [{ id: 'u1-a', label: 'Step 1', role: 'implement', state: 'thinking', lastActivityAt: 60_000 }],
      },
    });
    await Promise.resolve();
    // Even if client-local progress events keep arriving (bumping entry.at at 150s),
    // frozen daemon activity timestamps (> 120s old at 190s) still truthfully trip stalled!
    currentNow = 150_000;
    reportFn({
      kind: 'progress',
      line: 'Running step 1 (local poll)',
      waiting: false,
      run: {
        workId: 'work-99',
        state: 'running',
        status: 'running',
        lastActivityAt: 60_000,
        steps: [],
        activeChildren: [{ id: 'u1-a', label: 'Step 1', role: 'implement', state: 'thinking', lastActivityAt: 60_000 }],
      },
    });
    await Promise.resolve();
    currentNow = 190_000; // 130s > 120s watchdog since daemon's lastActivityAt=60_000
    expect(registry.getNode('wrapper-1')?.state).toBe('stalled');

    // Empty waiting line still sets fallback delegatedWorkWaiting and flips to awaiting-approval!
    reportFn({
      kind: 'progress',
      line: '',
      waiting: true,
      run: {
        workId: 'work-99',
        state: 'needs-you',
        status: 'awaiting-owner',
        lastActivityAt: 190_000,
        steps: [],
      },
    });
    await Promise.resolve();
    expect(record.delegatedWorkWaiting).toBe('Waiting for you');
    expect(registry.getNode('wrapper-1')?.state).toBe('awaiting-approval');

    unsubAgents();
    registry.dispose();
  });

  test('round-1 audit regressions: event-reach list:work notice, contracts.status revision, awaiting-owner planningPhase clear, planner/wire attribution, strict native bus isolation, terminal work.list guard, held/fixing live steps, and fleet.steer bounds + woke', async () => {
    // 1. LIST_CHANGED list:'work' without id passes event-reach for non-owner callers; summarizeContract revision tracks planningPhase.
    const projectId = projectIdentityOf('/tmp/gv-project');
    const cleanSubjects = eventSubjectsOf('runtime', {
      type: 'LIST_CHANGED',
      payload: { list: 'work', change: 'changed', project: projectId },
    });
    expect(cleanSubjects).toEqual([{ project: projectId }]);
    const droppedSubjects = eventSubjectsOf('runtime', {
      type: 'LIST_CHANGED',
      payload: { list: 'work', change: 'changed', id: 'ctr-12345678', project: projectId },
    });
    expect(droppedSubjects.some((s) => 'unrecognised' in s)).toBe(true);

    const revBefore = summarizeContract(makeContract({ status: 'planning', planningPhase: 'Shaping request' })).revision;
    const revAfter = summarizeContract(makeContract({ status: 'planning', planningPhase: 'Indexing repository' })).revision;
    expect(revAfter).not.toBe(revBefore);

    // 2. awaiting-owner / terminal guards on liveContractStatusLine + ownerProgress, and escalation.raise clears planningPhase.
    const pausedWithStalePhase = makeContract({ status: 'awaiting-owner', planningPhase: 'Checking deliverables with Jev' });
    expect(liveContractStatusLine(pausedWithStalePhase)).toBeUndefined();
    expect(ownerProgress(pausedWithStalePhase)).toBe('The work waits for you');
    expect(ownerProgress(makeContract({ status: 'passed', planningPhase: 'Merging worktree' }))).toBe('The work is done');

    const escalatingContract = makeContract({ status: 'judging', planningPhase: 'Checking deliverables with Jev' });
    const clearedPhases: Array<string | undefined> = [];
    const run = new ContractRun(
      escalatingContract,
      {
        native: undefined,
        now: () => 5_000,
        config: () => ({} as never),
        emit: () => {},
        touchAgent: () => {},
        contractMoved: () => {},
      },
      {
        fail: () => {},
        finishPassed: () => {},
        passGroup: () => {},
        cancel: () => {},
      },
    );
    const escalations = createEscalations({
      agentManager: { getStatus: () => null, cancel: () => false },
      configManager: { get: () => undefined, getCategory: () => ({}) } as never,
      runtimeBus: new RuntimeEventBus(),
      routeSelector: async () => ({ model: 'm', provider: 'p', reason: 'r' }),
      decompositionRunner: { run: async () => ({ status: 'cancelled', output: '', elapsedMs: 0 }) },
      plannerDeps: () => ({} as never),
      getStatus: () => null,
      groups: () => ({} as never),
      checks: () => ({} as never),
      continuePlanning: async () => {},
      ownerProgress: () => {},
      setLivePhase: (targetRun, phase) => {
        targetRun.contract.planningPhase = phase;
        clearedPhases.push(phase);
      },
    }, { rejudgeGroup: async () => {}, rejudgeDeliverable: async () => {} });
    escalations.raise(run, {
      scope: 'deliverable',
      targetId: escalatingContract.id,
      reason: 'owner-decision-needed',
      unmetCriterionIds: [],
      decisionIds: [],
      question: 'Accept result?',
      retryOrCancel: true,
    });
    expect(escalatingContract.status).toBe('awaiting-owner');
    expect(escalatingContract.planningPhase).toBeUndefined();
    expect(clearedPhases).toEqual([undefined]);

    // 3 & 4. Attached NativeFleetSource replacement with contractRunner, planner parentId + wire raw attribution,
    // and strict messageBus isolation when source.messageBus is undefined.
    const runtimeBus = new RuntimeEventBus();
    const mainBus = new AgentMessageBus();
    const mainAgents: AgentRecord[] = [];
    const noBusAgents: AgentRecord[] = [
      makeAgentRecord({ id: 'nobus-planner', outsideContract: true, template: 'general', status: 'running', startedAt: 1_000, fullOutput: 'secret-blob' }),
      makeAgentRecord({ id: 'nobus-unit-agent', contractId: 'ctr-nobus', contractUnitId: 'u1', contractRole: 'unit', template: 'research', status: 'running', startedAt: 1_100, fullOutput: 'secret-unit-blob' }),
      makeAgentRecord({ id: 'wakeable-failed', status: 'failed', startedAt: 1_200, completedAt: 1_300 }),
    ];
    mainBus.registerAgent({ agentId: 'nobus-planner', role: 'engineer' });
    mainBus.registerAgent({ agentId: 'nobus-unit-agent', role: 'engineer' });

    const noBusContract: ContractView = makeContract({
      id: 'ctr-nobus',
      status: 'running',
      plannerAgentIds: ['nobus-planner'],
      units: [{
        id: 'u1',
        groupId: 'g1',
        title: 'Research',
        goal: 'Research',
        brief: 'Research',
        role: 'research',
        dependsOn: [],
        files: [],
        attempts: 1,
        criteria: [],
        status: 'running',
        agentIds: ['nobus-unit-agent'],
        activeAgentId: 'nobus-unit-agent',
        checks: [],
        nudges: [],
        fixRounds: 0,
        freshAgents: 0,
        transportRetries: 0,
        touchedPaths: [],
        usage: emptyWorkItemUsage(),
      }],
    });

    const { registry } = createEmptyRegistryDeps(runtimeBus, () => 2_000, mainAgents, mainBus);
    let wokeCalls = 0;
    const noBusAgentManager = {
      list: () => [...noBusAgents],
      cancel: () => false,
      wakeWithSteer: (id: string) => {
        if (id === 'wakeable-failed') {
          wokeCalls += 1;
          return { woke: true, reason: 'woke' };
        }
        return { woke: false, reason: 'cannot wake' };
      },
    };
    // Initial attach without contractRunner, then replace under same id with contractRunner (mirroring activation).
    registry.attachNativeFleetSource!({ id: 'proj-nobus', agentManager: noBusAgentManager });
    const detachNoBus = registry.attachNativeFleetSource!({
      id: 'proj-nobus',
      agentManager: noBusAgentManager,
      contractRunner: { list: () => [noBusContract], cancel: () => false },
    });

    const plannerNode = registry.getNode('nobus-planner');
    expect(plannerNode?.parentId).toBe('contract:ctr-nobus');
    expect(plannerNode?.capabilities.steerable).toBe(false);
    expect(registry.getNode('nobus-unit-agent')?.capabilities.steerable).toBe(false);
    expect(registry.getNode('unit:ctr-nobus:u1')?.capabilities.steerable).toBe(false);

    // Steering an agent or unit whose attached source has messageBus: undefined MUST refuse and NOT post to mainBus!
    const steerAgent = registry.steer('nobus-planner', 'do something');
    expect(steerAgent).toEqual({ queued: false, reason: 'steering is unavailable: no message bus configured' });
    const steerUnit = registry.steer('unit:ctr-nobus:u1', 'do something');
    expect(steerUnit).toEqual({ queued: false, reason: 'steering is unavailable: no message bus configured' });
    expect(mainBus.getMessages('nobus-planner')).toHaveLength(0);
    expect(mainBus.getMessages('nobus-unit-agent')).toHaveLength(0);

    // toWireNode (fleet.snapshot) preserves contract attribution & template while stripping fullOutput/task blobs.
    const snapshotHandler = createFleetSnapshotHandler(registry);
    const snap = snapshotHandler({ query: {}, body: {}, context: {} as never, isAuthorized: () => true }) as {
      nodes: Array<{ id: string; parentId?: string; raw?: Record<string, unknown> }>;
    };
    const wirePlanner = snap.nodes.find((n) => n.id === 'nobus-planner');
    expect(wirePlanner?.parentId).toBe('contract:ctr-nobus');
    expect(wirePlanner?.raw).toEqual({ contractRole: 'planner', contractId: 'ctr-nobus', template: 'planner' });
    const wireUnitAgent = snap.nodes.find((n) => n.id === 'nobus-unit-agent');
    expect(wireUnitAgent?.raw).toEqual({ contractRole: 'unit', contractId: 'ctr-nobus', contractUnitId: 'u1', template: 'research' });

    // 8. fleet.steer enforces 20,000-char max text length and preserves woke: true.
    const fleetCatalog = new GatewayMethodCatalog();
    registerFleetControlGatewayMethods(fleetCatalog, registry);
    try {
      await invokeCatalog(fleetCatalog, 'fleet.steer', { id: 'nobus-planner', text: 'x'.repeat(FLEET_STEER_MAX_TEXT_LENGTH + 1) });
      throw new Error('expected fleet.steer to reject oversized text');
    } catch (error) {
      expect(error).toBeInstanceOf(GatewayVerbError);
      expect((error as GatewayVerbError).code).toBe('INVALID_ARGUMENT');
      expect((error as GatewayVerbError).status).toBe(400);
      expect((error as GatewayVerbError).field).toBe('text');
    }
    const wokeResult = await invokeCatalog(fleetCatalog, 'fleet.steer', { id: 'wakeable-failed', text: 'try again' }) as {
      queued: boolean;
      woke?: boolean;
      messageId?: string;
    };
    expect(wokeResult.queued).toBe(true);
    expect(wokeResult.woke).toBe(true);
    expect(wokeCalls).toBe(1);

    detachNoBus();
    registry.dispose();

    // 6 & 7. routes/work.ts skips inspecting terminal works (no dead children leaked) and marks held/fixing as live steps.
    const inspectedIds: string[] = [];
    const terminalContract: ContractView = makeContract({
      id: 'ctr-done0001',
      status: 'passed',
      plannerAgentIds: ['dead-planner-1'],
      units: [{
        id: 'u-done',
        groupId: 'g1',
        title: 'Finished step',
        goal: 'Done',
        brief: 'Done',
        role: 'implement',
        dependsOn: [],
        files: [],
        attempts: 1,
        criteria: [],
        status: 'passed',
        agentIds: ['dead-unit-1'],
        activeAgentId: 'dead-unit-1',
        checks: [],
        nudges: [],
        fixRounds: 0,
        freshAgents: 0,
        transportRetries: 0,
        touchedPaths: [],
        usage: emptyWorkItemUsage(),
      }],
    });
    const heldFixingContract: ContractView = makeContract({
      id: 'ctr-live0002',
      status: 'fixing',
      units: [
        {
          id: 'u-held',
          groupId: 'g1',
          title: 'Held step',
          goal: 'Held',
          brief: 'Held',
          role: 'implement',
          dependsOn: [],
          files: [],
          attempts: 1,
          criteria: [],
          status: 'held',
          agentIds: ['held-agent-1'],
          activeAgentId: 'held-agent-1',
          checks: [],
          nudges: [],
          fixRounds: 0,
          freshAgents: 0,
          transportRetries: 0,
          touchedPaths: [],
          usage: emptyWorkItemUsage(),
        },
        {
          id: 'u-fixing',
          groupId: 'g1',
          title: 'Fixing step',
          goal: 'Fix',
          brief: 'Fix',
          role: 'implement',
          dependsOn: [],
          files: [],
          attempts: 1,
          criteria: [],
          status: 'fixing',
          agentIds: ['fixing-agent-1'],
          activeAgentId: 'fixing-agent-1',
          checks: [],
          nudges: [],
          fixRounds: 1,
          freshAgents: 0,
          transportRetries: 0,
          touchedPaths: [],
          usage: emptyWorkItemUsage(),
        },
      ],
    });
    const heldRecord = makeAgentRecord({ id: 'held-agent-1', status: 'running', startedAt: 10_000, progress: 'Waiting on check' });
    const fixingRecord = makeAgentRecord({ id: 'fixing-agent-1', status: 'running', startedAt: 11_000, progress: 'Repairing test failure' });

    const workCatalog = new GatewayMethodCatalog();
    registerWorkGatewayMethods(workCatalog, {
      projectId: 'proj-audit',
      reader: {
        projectId: 'proj-audit',
        readSnapshot: async () => ({
          projectId: 'proj-audit',
          works: [
            {
              work: { id: 'work-done', title: 'Done work', goal: 'Done', criteria: ['Done'], source: null, revision: 1, criteriaRevision: 1, reportedState: 'complete', currentAttemptId: 'att-done', createdAt: 1_000, updatedAt: 2_000 },
              attempt: { id: 'att-done', workId: 'work-done', predecessorId: null, ownerId: 'local-owner', revision: 1, state: 'complete', report: null, blocker: null, createdAt: 1_000, updatedAt: 2_000 },
              verification: { state: 'verified', reason: '' },
              attention: [],
            },
            {
              work: { id: 'work-fixing', title: 'Fixing work', goal: 'Fix', criteria: ['Fix'], source: null, revision: 1, criteriaRevision: 1, reportedState: 'in_progress', currentAttemptId: 'att-fix', createdAt: 10_000, updatedAt: 11_000 },
              attempt: { id: 'att-fix', workId: 'work-fixing', predecessorId: null, ownerId: 'local-owner', revision: 1, state: 'active', report: null, blocker: null, createdAt: 10_000, updatedAt: 11_000 },
              verification: { state: 'unverified', reason: '' },
              attention: [],
            },
          ],
          history: [],
        }) as unknown as Awaited<ReturnType<import('../platform/src/platform/workflow/work-ledger/index.js').WorkLedgerReadClient['readSnapshot']>>,
        history: async () => [],
        subscribe: () => () => {},
        dispose: () => {},
      },
      acquire: async () => ({
        statusByAttempt: (workId) => ({
          kind: 'execution',
          execution: { state: 'launch-claimed' } as never,
          contract: workId === 'work-done' ? terminalContract : heldFixingContract,
          currentTarget: null,
          currentAttempt: true,
          recovery: 'available' as const,
          integration: { state: 'unavailable' as const, reason: 'recovery-required' as const },
        }),
      }),
      inspectAgent: (id) => {
        inspectedIds.push(id);
        if (id === 'held-agent-1') return { record: heldRecord };
        if (id === 'fixing-agent-1') return { record: fixingRecord };
        return { record: makeAgentRecord({ id, status: 'completed', startedAt: 1_000, completedAt: 2_000 }) };
      },
    });

    const workRes = await invokeCatalog(workCatalog, 'work.list') as { works: WorkItemView[] };
    const doneWork = workRes.works.find((w) => w.id === 'work-done')!;
    const fixingWork = workRes.works.find((w) => w.id === 'work-fixing')!;
    expect(inspectedIds).not.toContain('dead-planner-1');
    expect(inspectedIds).not.toContain('dead-unit-1');
    expect(doneWork.run?.activeChildren).toBeUndefined();
    expect(fixingWork.run?.steps.find((s) => s.id === 'u-held')?.agentId).toBe('held-agent-1');
    expect(fixingWork.run?.steps.find((s) => s.id === 'u-held')?.activity).toBe('Waiting on check');
    expect(fixingWork.run?.steps.find((s) => s.id === 'u-fixing')?.agentId).toBe('fixing-agent-1');
    expect(fixingWork.run?.steps.find((s) => s.id === 'u-fixing')?.activity).toBe('Repairing test failure');
  });
});
