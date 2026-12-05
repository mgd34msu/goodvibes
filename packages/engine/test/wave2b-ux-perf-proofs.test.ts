import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ContractView } from '../platform/src/platform/contract/types.js';
import { bridgeContractQuestionsToInbox } from '../platform/src/platform/contract/owner-inbox-bridge.js';
import { ApprovalBroker } from '../platform/src/platform/control-plane/approval-broker.js';
import { createOwnerInbox } from '../platform/src/platform/control-plane/owner-inbox.js';
import { GatewayMethodCatalog } from '../platform/src/platform/control-plane/method-catalog.js';
import { registerWorkGatewayMethods } from '../platform/src/platform/control-plane/routes/work.js';
import {
  steerOrchestratorRunningTurn,
  takeOrchestratorTurnSteers,
} from '../platform/src/platform/core/orchestrator-queue.js';
import type { TurnSteerEntry } from '../platform/src/platform/core/orchestrator-types.js';
import type { ProcessNode } from '../platform/src/platform/runtime/fleet/types.js';
import { SessionUnionCache } from '../platform/src/platform/runtime/session-spine/union-cache.js';
import type { Line } from '../platform/src/platform/types/grid.js';
import { extractDelegatedWorkRunView } from '../terminal-shell/src/agent-turn/daemon-work-delegation.js';
import { createAgentViewRenderer } from '../terminal-shell/src/agent-view-render.js';
import { TerminalBuffer } from '../terminal-shell/src/renderer/buffer.js';
import { renderQueuedPromptsLine } from '../terminal-shell/src/renderer/shell-footer.js';
import { renderThrobberLine, resolveThrobberActivity } from '../terminal-shell/src/renderer/throbber.js';
import { WorkTreeController } from '../terminal-shell/src/work-tree-focus.js';
import { buildTurnModel } from '../terminal-shell/src/work-tree-model.js';

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function lineToText(line: Line): string {
  return line.map((cell) => cell.char).join('').trimEnd();
}

function makeDaemonChildNode(overrides: Partial<ProcessNode> = {}): ProcessNode {
  return {
    id: 'agent-researcher-1',
    kind: 'agent',
    label: 'researcher',
    state: 'executing-tool',
    serves: 'you',
    model: 'claude-sonnet-4-5',
    startedAt: 10_000,
    elapsedMs: 42_000,
    currentActivity: { kind: 'tool', text: 'read packages/engine/index.ts', toolName: 'read', at: 50_000 },
    costUsd: null,
    costState: 'unpriced',
    capabilities: { interruptible: false, killable: false, pausable: false, resumable: false, steerable: false },
    raw: { contractId: 'contract-1', template: 'researcher', contractRole: 'unit' },
    ...overrides,
  };
}

function makeMinimalContractView(overrides: Partial<ContractView> = {}): ContractView {
  return {
    schemaVersion: 2,
    id: 'contract-1',
    sessionId: 'sess-1:work:work-1',
    ownerAgentId: 'owner-1',
    ask: 'Audit repo',
    goal: 'Audit repo',
    projectRoot: '/tmp/nonexistent-project-root-wave2b',
    isolation: 'worktree',
    worktreePath: '/tmp/nonexistent-worktree-path-wave2b',
    branch: 'contract/contract-1',
    baseBranch: 'main',
    origin: 'external',
    status: 'awaiting-owner',
    createdAt: 1_000,
    plannerAgentIds: [],
    criteria: [],
    groups: [],
    units: [],
    checks: [],
    escalations: [
      {
        id: 'esc-1',
        scope: 'unit',
        targetId: 'u1',
        reason: 'stalled',
        question: 'Should we proceed with option A?',
        unmetCriterionIds: [],
        at: 2_000,
      },
    ],
    decisions: [],
    fixRounds: 0,
    judgmentUsage: { calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    durableAdmission: {
      schemaVersion: 2,
      key: { workId: 'work-1', criteriaId: 'c1', criteriaRevision: '1', attemptId: 'att-1' },
      binding: {
        sourceId: 's1',
        inputRevision: 'i1',
        actionId: 'a1',
        actionRevision: 'r1',
        authorityId: 'auth1',
        authorityRevision: 'ar1',
        scopeId: 'sc1',
        scopeRevision: 'sr1',
      },
      contractId: 'contract-1',
      ownerAgentId: 'owner-1',
      payloadRevision: 'p1',
      input: { ask: 'Audit repo', projectRoot: '/tmp/nonexistent-project-root-wave2b', sessionId: 'sess-1:work:work-1', origin: 'external', isolation: 'worktree' },
    },
    ...overrides,
  } as unknown as ContractView;
}

describe('Wave 2B production UX & perf proofs', () => {
  test('Risk 1: delegated agent carries live structured progress into work tree, agent view, and throbber', () => {
    const runView = extractDelegatedWorkRunView('work-42', 'running', {
      contractId: 'contract-42',
      status: 'running',
      statusLine: '2/4 steps done · running: Step 3',
      steps: [
        { id: 'u1', title: 'Step 1', status: 'passed', role: 'researcher' },
        { id: 'u2', title: 'Step 2', status: 'passed', role: 'researcher' },
        { id: 'u3', title: 'Step 3', status: 'running', role: 'engineer', heardAt: 100_000 },
        { id: 'u4', title: 'Step 4', status: 'pending', role: 'reviewer' },
      ],
    });
    expect(runView.contractId).toBe('contract-42');
    expect(runView.steps).toHaveLength(4);
    expect(runView.steps[2]?.title).toBe('Step 3');

    const child = makeDaemonChildNode({ parentId: 'unit:contract-42:u3', raw: { contractId: 'contract-42', template: 'researcher' } });
    const laneInfo = {
      id: 'agent-delegated-1',
      name: 'engineer',
      task: 'Investigate production latency',
      status: 'running' as const,
      startedAt: 10_000,
      toolCallCount: 0,
      messages: [],
      progress: '"Investigate production latency": 2/4 steps done · running: Step 3',
      delegatedWorkId: 'work-42',
      delegatedRun: runView,
      daemonChildren: [child],
    };

    const turn = buildTurnModel({
      messages: [
        {
          role: 'assistant',
          content: '',
          toolCalls: [{ id: 'call-1', name: 'agent', arguments: { mode: 'spawn', task: 'Investigate production latency' } }],
        },
        {
          role: 'tool',
          callId: 'call-1',
          content: JSON.stringify({ agentId: 'agent-delegated-1' }),
          outcome: 'ok',
        },
      ],
      offset: 0,
      unit: { kind: 'turn', start: 0, end: 1, headIndex: 0 },
      sources: {
        agent: (id) => (id === 'agent-delegated-1' ? laneInfo : null),
        now: () => 105_000,
      },
      collapse: new Map(),
      streamingIndex: -1,
    });
    const childBeads = turn.rows.filter((row) => row.kind === 'bead' && row.bead.lane === 'agent-delegated-1');
    expect(childBeads.length).toBeGreaterThanOrEqual(5); // 4 steps + 1 daemon child
    expect(turn.live).toBe(true);

    const renderAgentView = createAgentViewRenderer({
      drawConversationTurn: () => ({
        lines: [],
        trailingSeparator: false,
        blocks: [],
        errorLines: [],
        messageLines: new Map(),
        focusIds: new Set(),
        tail: { gutter: [], gutterWidth: 0 },
      }),
      appendConversationMessages: () => {},
    });
    const renderedLines = renderAgentView({
      width: 120,
      agent: laneInfo,
      messages: [],
      colorIndex: 1,
      parentName: 'main',
      sources: { now: () => 105_000 },
      collapse: new Map(),
      glyphSet: 'rounded',
      frame: 0,
      now: 105_000,
      queuedSteers: [],
    }).map(lineToText).join('\n');
    expect(renderedLines).not.toContain('No transcript yet: the agent has not taken a turn.');
    expect(renderedLines).toContain('2/4 steps done · running: Step 3');
    expect(renderedLines).toContain('Steps (2/4 done)');
    expect(renderedLines).toContain('Step 3');
    expect(renderedLines).toContain('researcher');
    expect(renderedLines).toContain('claude-sonnet-4-5');
    expect(renderedLines).toContain('read packages/engine/index.ts');

    const activity = resolveThrobberActivity({
      turnActive: false,
      runningAgentCount: 1,
      runningAgentSubject: '2/4 steps done · running: Step 3',
      runningAgentStartedAtMs: 1_000,
      compacting: false,
      modelPhrase: 'Thinking...',
      now: 1_000 + 381_000, // 6m21s
    });
    expect(activity).toEqual({
      kind: 'agents',
      count: 1,
      subject: '2/4 steps done · running: Step 3',
      elapsedMs: 381_000,
    });
    const throbberText = lineToText(renderThrobberLine(120, { spinner: '⠋', frame: 0, activity: activity! }));
    expect(throbberText).toContain('Waiting for 1 agent');
    expect(throbberText).toContain('2/4 steps done · running: Step 3');
    expect(throbberText).toContain('6m21s');
  });

  test('Risk 2: TerminalBuffer uses copy-on-write rows + zero-alloc blitLine, WorkTree throttles delegated tickLive, and SessionUnionCache aborts + backs off probes', async () => {
    // 2a. TerminalBuffer COW + zero-alloc blitLine
    const source = new TerminalBuffer(20, 4);
    source.setCell(0, 1, { char: 'A', fg: '#fff' });
    const target = new TerminalBuffer(20, 4);
    target.reset(20, 4, source);
    expect(target.cells[0]).toBe(source.cells[0]);
    expect(target.cells[1]).toBe(source.cells[1]);
    expect(target.dirtyRows.every((d) => !d)).toBe(true);

    // Identical blitLine keeps the exact shared row reference and does not dirty
    const row1Before = target.cells[1];
    target.blitLine(1, source.cells[1]!);
    expect(target.cells[1]).toBe(row1Before);
    expect(target.dirtyRows[1]).toBe(false);

    // Mutating target via setCell clones row 1 without touching source
    target.setCell(0, 1, { char: 'B', fg: '#fff' });
    expect(target.cells[1]).not.toBe(source.cells[1]);
    expect(source.getCell(0, 1)?.char).toBe('A');
    expect(target.getCell(0, 1)?.char).toBe('B');
    expect(target.dirtyRows[1]).toBe(true);
    expect(target.cells[0]).toBe(source.cells[0]); // untouched row still shared

    // W2-05: Symmetric CoW — mutating source on a shared row clones source's row without corrupting target
    source.setCell(0, 0, { char: 'Z', fg: '#0f0' });
    expect(source.cells[0]).not.toBe(target.cells[0]);
    expect(source.getCell(0, 0)?.char).toBe('Z');
    expect(target.getCell(0, 0)?.char).toBe(' ');

    // 2b. WorkTreeController throttled tickLive (500ms normal, 1000ms delegated-only)
    let liveDirtyCount = 0;
    const workTree = new WorkTreeController({
      blocks: () => [],
      collapseState: () => new Map(),
      markDirty: () => {},
      markLiveDirty: () => { liveDirtyCount += 1; },
      noteUserTouch: () => {},
      drewLive: () => true,
    });
    workTree.tickLive(10_000, false);
    const baseline = liveDirtyCount;
    workTree.tickLive(10_150, false);
    workTree.tickLive(10_499, false);
    expect(liveDirtyCount).toBe(baseline);
    workTree.tickLive(10_500, false);
    expect(liveDirtyCount).toBe(baseline + 1);
    workTree.tickLive(20_000, true);
    const delegatedBase = liveDirtyCount;
    workTree.tickLive(20_600, true);
    expect(liveDirtyCount).toBe(delegatedBase);
    workTree.tickLive(21_000, true);
    expect(liveDirtyCount).toBe(delegatedBase + 1);

    // 2c. SessionUnionCache aborts timed-out probe, disables retry, and backs off 5s -> 10s -> 20s -> 30s cap
    const scheduledTimeouts: Array<{ readonly id: number; readonly ms: number; readonly fn: () => void; cleared: boolean }> = [];
    let nextTimerId = 1;
    const fakeScheduler = {
      setTimeout: (fn: () => void, ms: number): ReturnType<typeof setTimeout> => {
        const entry = { id: nextTimerId++, ms, fn, cleared: false };
        scheduledTimeouts.push(entry);
        return entry.id as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeout: (handle: ReturnType<typeof setTimeout>): void => {
        const found = scheduledTimeouts.find((e) => e.id === (handle as unknown as number));
        if (found) found.cleared = true;
      },
    };
    const seenSignals: AbortSignal[] = [];
    const seenRetries: Array<false | undefined> = [];
    let shouldSucceed = false;

    const cache = new SessionUnionCache({
      local: { listSessions: () => [], getSession: () => null },
      refreshIntervalMs: 5_000,
      probeTimeoutMs: 4_000,
      scheduler: fakeScheduler,
    });
    cache.activate({
      list: (_limit, opts) => {
        if (opts?.signal) seenSignals.push(opts.signal);
        seenRetries.push(opts?.retry);
        if (shouldSucceed) return Promise.resolve([]);
        return new Promise((_resolve, reject) => {
          opts?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      },
    });
    // Trigger 4 consecutive probe timeouts and verify abort + exponential backoff (10s -> 20s -> 30s -> 30s)
    const expectedDelays = [10_000, 20_000, 30_000, 30_000];
    for (let i = 0; i < expectedDelays.length; i++) {
      const probeTimer = scheduledTimeouts.find((e) => !e.cleared && e.ms === 4_000);
      expect(probeTimer).toBeDefined();
      probeTimer!.cleared = true;
      probeTimer!.fn();
      await Promise.resolve();
      await Promise.resolve();
      expect(seenSignals[i]?.aborted).toBe(true);
      expect(seenRetries[i]).toBe(false);
      expect(cache.nextProbeDelayMs()).toBe(expectedDelays[i]!);
      // Fire the backoff timer for the next attempt (except after the last failure)
      const nextProbe = scheduledTimeouts.find((e) => !e.cleared && e.ms === expectedDelays[i]!);
      expect(nextProbe).toBeDefined();
      nextProbe!.cleared = true;
      if (i < expectedDelays.length - 1) nextProbe!.fn();
    }
    // Recovery resets backoff back to 5_000ms
    shouldSucceed = true;
    await cache.refresh();
    expect(cache.crossSurfaceView.online).toBe(true);
    expect(cache.nextProbeDelayMs()).toBe(5_000);
    cache.dispose();

    // W2-03: dispose() while a probe is in flight must never resurrect polling or fire onTransition
    const disposeTimers: Array<{ readonly id: number; readonly ms: number; readonly fn: () => void; cleared: boolean }> = [];
    let disposeTimerSeq = 1;
    let resolveInFlight: ((rows: readonly []) => void) | undefined;
    let transitionsAfterDispose = 0;
    const disposeCache = new SessionUnionCache({
      local: { listSessions: () => [], getSession: () => null },
      refreshIntervalMs: 5_000,
      probeTimeoutMs: 4_000,
      scheduler: {
        setTimeout: (fn, ms) => {
          const entry = { id: disposeTimerSeq++, ms, fn, cleared: false };
          disposeTimers.push(entry);
          return entry.id as unknown as ReturnType<typeof setTimeout>;
        },
        clearTimeout: (handle) => {
          const found = disposeTimers.find((e) => e.id === (handle as unknown as number));
          if (found) found.cleared = true;
        },
      },
    });
    disposeCache.setOnTransition(() => { transitionsAfterDispose += 1; });
    disposeCache.activate({
      list: () => new Promise((resolve) => { resolveInFlight = resolve; }),
    });
    disposeCache.dispose();
    const timerCountAtDispose = disposeTimers.length;
    resolveInFlight?.([]);
    await Promise.resolve();
    await Promise.resolve();
    expect(disposeCache.getMode()).toBe('local');
    expect(disposeTimers.length).toBe(timerCountAtDispose);
    expect(disposeTimers.every((t) => t.cleared)).toBe(true);
    expect(transitionsAfterDispose).toBe(0);
  });

  test('Risk 3: dead/failed awaiting-owner work settles to failed and retires inbox questions and contract approvals', async () => {
    const dir = makeTempDir('gv-wave2b-inbox-');
    const broker = new ApprovalBroker({ storePath: join(dir, 'approvals.jsonl') });
    const inbox = createOwnerInbox({ questionsPath: join(dir, 'inbox.sqlite'), approvals: broker });

    // Raise one approval tied to the contract's dedicated work session, one retry-agent approval
    // on the SAME work session (must NOT be cancelled by contract-1 retiring), and one unrelated user-session approval
    const raisedContractApproval = await broker.raiseApproval({
      sessionId: 'sess-1:work:work-1',
      request: {
        callId: 'c-work',
        tool: 'exec',
        args: { command: 'rm -rf dist' },
        category: 'execute',
        analysis: { classification: 'destructive-shell', riskLevel: 'high', reasons: ['destructive'], summary: 'rm -rf dist' },
        attribution: { kind: 'background-agent', agentId: 'unit-agent-1', template: 'engineer' },
      },
    });
    const raisedRetryAgentApproval = await broker.raiseApproval({
      sessionId: 'sess-1:work:work-1',
      request: {
        callId: 'c-work-retry',
        tool: 'exec',
        args: { command: 'bun test' },
        category: 'execute',
        analysis: { classification: 'shell', riskLevel: 'medium', reasons: ['shell'], summary: 'bun test' },
        attribution: { kind: 'background-agent', agentId: 'retry-agent-2', template: 'engineer' },
      },
    });
    const raisedUnrelatedApproval = await broker.raiseApproval({
      sessionId: 'sess-interactive',
      request: {
        callId: 'c-user',
        tool: 'exec',
        args: { command: 'echo hi' },
        category: 'execute',
        analysis: { classification: 'shell', riskLevel: 'medium', reasons: ['shell'], summary: 'echo hi' },
      },
    });

    let contractView: ContractView = makeMinimalContractView({
      units: [
        {
          id: 'u1',
          groupId: 'g1',
          title: 'Step 1',
          brief: 'Do step 1',
          goal: 'Do step 1',
          role: 'engineer',
          dependsOn: [],
          status: 'awaiting-owner',
          agentIds: ['unit-agent-1'],
          criteria: [],
          checks: [],
          nudges: [],
        },
      ] as unknown as ContractView['units'],
    });
    let listener: ((event: { readonly type: 'CONTRACT_ESCALATED' | 'CONTRACT_FAILED'; readonly contractId?: string; readonly escalationId?: string }) => void) | undefined;
    const stopBridge = bridgeContractQuestionsToInbox(
      {
        get: (id) => (id === contractView.id ? contractView : null),
        list: () => (contractView.status === 'failed' ? [] : [contractView]),
        reply: async () => ({ escalationId: 'esc-1', reading: 'reject', outcome: 'act', action: 'stopped' }),
      },
      (cb) => {
        listener = cb as typeof listener;
        return () => { listener = undefined; };
      },
      inbox,
    );

    // Bridge posted the open question for awaiting-owner contract
    expect(inbox.listNow({ status: 'open', kinds: ['question'] }).length).toBe(1);
    expect(inbox.listNow({ status: 'open', kinds: ['approval'] }).length).toBe(3);

    // Contract fails -> bridge withdraws open question AND retires only contract-1's agent approval
    // (preserving retry-agent-2 on the same session and the unrelated interactive-session approval)
    contractView = makeMinimalContractView({
      status: 'failed',
      units: contractView.units,
      escalations: [{ ...contractView.escalations[0]!, resolvedAt: 5_000 }],
    });
    listener?.({ type: 'CONTRACT_FAILED', contractId: 'contract-1' });
    const contractDecision = await raisedContractApproval.decision;
    expect(contractDecision.approved).toBe(false);
    expect(inbox.listNow({ status: 'open', kinds: ['question'] })).toHaveLength(0);
    const remainingOpenApprovals = inbox.listNow({ status: 'open', kinds: ['approval'] });
    expect(remainingOpenApprovals).toHaveLength(2);
    expect(remainingOpenApprovals.map((item) => item.sessionId).sort()).toEqual(['sess-1:work:work-1', 'sess-interactive']);

    // Clean up remaining approvals & bridge
    for (const open of remainingOpenApprovals) {
      await broker.cancelApproval(open.id, { actor: 'test', expectedRevision: undefined, note: 'cleanup' });
    }
    await raisedRetryAgentApproval.decision;
    await raisedUnrelatedApproval.decision;
    stopBridge();
    inbox.dispose();

    // Dead-after-restart work item in `work.list` settles to `failed` with no open questions (never stuck in `needs-you`)
    const catalog = new GatewayMethodCatalog();
    const deadContract = makeMinimalContractView({ status: 'awaiting-owner' });
    registerWorkGatewayMethods(catalog, {
      projectId: 'proj-1',
      reader: {
        projectId: 'proj-1',
        readSnapshot: async () => ({
          projectId: 'proj-1',
          works: [
            {
              work: {
                id: 'work-1',
                title: 'Dead after restart',
                goal: 'Audit repo',
                criteria: ['Done'],
                source: null,
                revision: 1,
                criteriaRevision: 1,
                reportedState: 'blocked',
                currentAttemptId: 'att-1',
                createdAt: 1_000,
                updatedAt: 2_000,
              },
              attempt: {
                id: 'att-1',
                workId: 'work-1',
                predecessorId: null,
                ownerId: 'local-owner',
                revision: 1,
                state: 'active',
                report: null,
                blocker: 'Waits for you in Work: Should we proceed?',
                createdAt: 1_000,
                updatedAt: 2_000,
              },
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
        statusByAttempt: () => ({
          kind: 'execution',
          execution: { state: 'launch-claimed' } as never,
          contract: deadContract,
          currentTarget: null,
          currentAttempt: true,
          recovery: 'required',
          integration: { state: 'unavailable', reason: 'recovery-required' },
        }),
      }),
    });
    const nativeSnapshot = {
      kind: 'local' as const,
      tokenId: 'tok-local',
      principalId: 'local-owner',
      authorityId: 'local-owner',
      authorityRevision: 'tok-local',
      scopes: ['read:work-ledger', 'write:fleet'],
    };
    const listResult = await catalog.invoke('work.list', {
      query: {},
      body: {},
      isAuthorized: () => true,
      nativeExecutionAuthority: {
        current: () => nativeSnapshot,
        withCurrent: async (_expected, callback) => callback(() => nativeSnapshot),
      },
      context: {
        principalId: 'local-owner',
        principalKind: 'user',
        admin: true,
        scopes: ['read:work-ledger', 'write:fleet'],
        transport: 'loopback',
        clientKind: 'tui',
      },
    }) as { readonly works: readonly { readonly id: string; readonly state: string; readonly run: { readonly status: string; readonly questions: readonly unknown[] } | null }[] };
    expect(listResult.works[0]?.state).toBe('failed');
    expect(listResult.works[0]?.run?.status).toBe('failed');
    expect(listResult.works[0]?.run?.questions).toEqual([]);
  });

  test('Risk 4: mid-turn steered/queued prompt renders visibly above composer immediately and clears on dequeue', () => {
    const turnSteers: TurnSteerEntry[] = [];
    let renderCalls = 0;
    const host = {
      isDisposed: () => false,
      isTurnInFlight: () => true,
      turnSteers,
      requestRender: () => { renderCalls += 1; },
    };

    expect(steerOrchestratorRunningTurn(host, 'stop')).toBe(true);
    expect(renderCalls).toBe(1);
    const singleLine = renderQueuedPromptsLine(80, turnSteers.map((s) => s.text));
    expect(singleLine).not.toBeNull();
    expect(lineToText(singleLine!)).toContain('⧗ Queued: stop');

    expect(steerOrchestratorRunningTurn(host, 'also check tests')).toBe(true);
    const multiLine = renderQueuedPromptsLine(80, turnSteers.map((s) => s.text));
    expect(multiLine).not.toBeNull();
    expect(lineToText(multiLine!)).toContain('⧗ Queued (2): stop · also check tests');

    // Once dequeued into the transcript, the queued-prompt pill disappears completely
    const dequeued = takeOrchestratorTurnSteers(turnSteers);
    expect(dequeued).toEqual(['stop', 'also check tests']);
    expect(renderQueuedPromptsLine(80, turnSteers.map((s) => s.text))).toBeNull();
  });
});
