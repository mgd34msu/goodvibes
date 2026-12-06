// Proves: First-class daemon child tabs (with redundant wrapper suppression, breadcrumbs, rolling activity feed, clickable step/child rows, and async fleet.steer/fleet.stop), clickable work-tree beads in main, and the bottom status-bar agents discoverability pill (including stalled counts and narrow-width drop priority).
// Red when: Daemon child agents lose tabs/breadcrumbs/colors, wrapper suppression hides owner-waiting work or blocks manual inspection, daemon steer/stop breaks or routes into replyToOwner, main work-tree beads lose agentId click routing, or status-line agents pill stops rendering/tagging/degrading cleanly.

import { describe, expect, test } from 'bun:test';
import type { ProcessNode, SteerResult } from '../platform/src/platform/runtime/fleet/types.js';
import type { AgentRecord } from '../platform/src/platform/tools/agent/record.js';
import type { Line } from '../platform/src/platform/types/grid.js';
import { extractDelegatedWorkRunView } from '../terminal-shell/src/agent-turn/daemon-work-delegation.js';
import { createAgentViewRenderer } from '../terminal-shell/src/agent-view-render.js';
import { createFeedTokenRoutes } from '../terminal-shell/src/feed-token-routes.js';
import { createHeaderRenderer } from '../terminal-shell/src/renderer/header-line.js';
import { renderStatusLine, type StatusTarget } from '../terminal-shell/src/renderer/status-line.js';
import { activeTokens } from '../terminal-shell/src/renderer/theme.js';
import { handleSessionViewToken } from '../terminal-shell/src/session-view-input.js';
import { createDaemonFleetActions, SessionViews } from '../terminal-shell/src/session-views.js';
import { WorkBoardModal } from '../terminal-shell/src/work-board-input.js';
import { handleWorkTreeToken } from '../terminal-shell/src/work-tree-input.js';
import { buildTurnModel } from '../terminal-shell/src/work-tree-model.js';
import { renderTurn } from '../terminal-shell/src/work-tree-render.js';
import { countActiveAgentsAndStalled } from '../terminal-shell/src/work-tree-sources.js';

function lineToText(line: Line): string {
  return line.map((cell) => cell.char).join('').trimEnd();
}

function makeDaemonChildNode(overrides: Partial<ProcessNode> = {}): ProcessNode {
  return {
    id: 'agent-research-1',
    kind: 'agent',
    label: 'server',
    state: 'executing-tool',
    serves: 'you',
    model: 'claude-sonnet-4-5',
    startedAt: 10_000,
    elapsedMs: 32_000,
    usage: {
      inputTokens: 12_400,
      outputTokens: 3_100,
      cacheReadTokens: 8_000,
      cacheWriteTokens: 0,
      llmCallCount: 4,
      turnCount: 3,
      toolCallCount: 7,
    },
    currentActivity: { kind: 'tool', text: 'read src/server.ts', toolName: 'read', at: 40_000 },
    costUsd: 0.08,
    costState: 'priced',
    capabilities: { interruptible: true, killable: true, pausable: false, resumable: false, steerable: true },
    raw: { contractId: 'contract-99', template: 'research', contractRole: 'unit', contractUnitId: 'u-server' },
    ...overrides,
  };
}

function makeDelegatedWrapperRecord(overrides: Partial<AgentRecord> = {}): AgentRecord {
  const runView = extractDelegatedWorkRunView('work-99', 'running', {
    contractId: 'contract-99',
    status: 'running',
    statusLine: '1/2 steps done · running: Inspect server',
    planningPhase: 'Planning verification steps',
    lastActivityAt: 41_000,
    recentActivity: [
      { at: 15_000, kind: 'phase', state: 'running', agentLabel: 'planner', text: 'Outlined 2 implementation steps' },
      { at: 38_000, kind: 'tool', state: 'executing-tool', agentId: 'agent-research-1', agentLabel: 'research', text: 'rg handleRequest src/' },
    ],
    steps: [
      { id: 'u-server', title: 'Inspect server', status: 'running', role: 'research', model: 'claude-sonnet-4-5', activity: 'reading src/server.ts', heardAt: 40_000 },
      { id: 'u-integ', title: 'Verify integration', status: 'pending', role: 'integration', agentId: 'agent-integ-1' },
    ],
    activeChildren: [
      {
        id: 'agent-research-1',
        label: 'server',
        role: 'research',
        model: 'claude-sonnet-4-5',
        state: 'executing-tool',
        activity: 'read src/server.ts',
        startedAt: 10_000,
        lastActivityAt: 40_000,
        contractUnitId: 'u-server',
        toolCalls: 7,
        turnCount: 3,
        inputTokens: 12_400,
        outputTokens: 3_100,
        cacheReadTokens: 8_000,
        filesRead: 5,
        filesChanged: 2,
        recentActivity: [
          { at: 20_000, kind: 'tool', state: 'executing-tool', text: 'glob src/**/*.ts' },
          { at: 35_000, kind: 'tool', state: 'executing-tool', text: 'read src/auth.ts' },
        ],
      },
    ],
  });
  return {
    id: 'agent-wrapper-1',
    template: 'general',
    task: 'Audit server authentication flow',
    status: 'running',
    startedAt: 5_000,
    toolCallCount: 0,
    delegatedWorkId: 'work-99',
    delegatedRun: runView,
    progress: '"Audit server authentication flow": 1/2 steps done · running: Inspect server',
    ...overrides,
  } as AgentRecord;
}

describe('Daemon child tabs, work-tree bead routing, and status-line agents pill', () => {
  test('SessionViews surfaces daemon child tabs, suppresses redundant wrapper until needed, renders thread view + clickable blocks, and routes async steer/stop', async () => {
    let now = 42_000;
    let wrapper = makeDelegatedWrapperRecord();
    let fleetNodes: ProcessNode[] = [
      makeDaemonChildNode({
        id: 'agent-planner-1',
        label: 'planner',
        state: 'thinking',
        startedAt: 8_000,
        currentActivity: { kind: 'phase', text: 'Drafting contract plan', at: 39_000 },
        raw: { contractId: 'contract-99', template: 'planner', contractRole: 'planner' },
      }),
      makeDaemonChildNode(),
    ];
    let renderCount = 0;
    const steerCalls: Array<{ id: string; text: string }> = [];
    const killCalls: string[] = [];
    let ownerReplyCalls = 0;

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

    const views = new SessionViews(
      {
        conversation: {
          laneColorOf: (id) => (id === 'agent-wrapper-1' ? 1 : undefined),
          getWorkTreeSources: () => ({ now: () => now }),
          getTreeGlyphSet: () => 'rounded',
        },
        agentManager: {
          list: () => [wrapper],
          getStatus: (id) => (id === wrapper.id ? wrapper : null),
          getConversationSnapshot: () => [],
        },
        processManager: {
          list: () => [],
          getStatus: () => undefined,
          stop: () => false,
        },
        fleetNodes: () => fleetNodes,
        steer: async (id, text): Promise<SteerResult> => {
          steerCalls.push({ id, text });
          return { queued: true, messageId: 'msg-1' };
        },
        killAgent: async (id): Promise<readonly string[]> => {
          killCalls.push(id);
          return [id];
        },
        contractRunner: {
          cancel: () => true,
          reply: async () => {
            ownerReplyCalls++;
            return { escalationId: 'esc-1', reading: 'approve', outcome: 'accepted', action: 'approved' } as never;
          },
        },
        mainBusy: () => true,
        mainModel: () => 'claude-opus-4-6',
        promptText: () => '',
        requestRender: () => { renderCount++; },
        now: () => now,
        pollMs: 0,
      },
      {
        renderHeader: (() => {
          const header = createHeaderRenderer({ brand: 'GoodVibes', defaultVersion: '3.9.2' });
          return (width, model, title, version, view) => header(width, model, title, undefined, version, undefined, view);
        })(),
        renderAgentView,
        createLineCache: () => ({ renderInto: () => {}, clear: () => {} }),
        preferSourceMessages: true,
        preferRunnerContract: false,
      },
    );

    // 1. Redundant delegated wrapper `general` is suppressed while live daemon children exist and it does not wait for owner
    const topSessions = views.focus.sessions();
    expect(topSessions.map((s) => s.name)).toEqual(['main', 'planner', 'research · server']);
    expect(topSessions.some((s) => s.target.kind === 'agent' && s.target.id === 'agent-wrapper-1')).toBe(false);

    // Next-session cycle from main jumps straight into the first live daemon child (`planner`)
    views.cycle(1);
    expect(views.focus.current).toEqual({ kind: 'agent', id: 'agent-planner-1' });
    // Breadcrumb & Esc skip the suppressed wrapper cleanly back to main
    expect(views.focus.breadcrumb().map((t) => views.focus.nameOf(t))).toEqual(['main', 'planner']);
    views.escape();
    expect(views.focus.current).toEqual({ kind: 'main' });

    // Distinct non-spine lane colors for daemon children
    const plannerColor = views.colorOf({ kind: 'agent', id: 'agent-planner-1' });
    const researchColor = views.colorOf({ kind: 'agent', id: 'agent-research-1' });
    expect(plannerColor).not.toBe('');
    expect(researchColor).not.toBe('');

    // 2. Manual open of the delegated wrapper (`general`) still works, shows rich run details + clickable blocks, and disables direct steering
    expect(views.open({ kind: 'agent', id: 'agent-wrapper-1' })).toBe(true);
    const wrapperFrame = views.frame(120)!;
    expect(wrapperFrame.footer.disabledReason).toContain('No direct input on contract summary');
    expect(wrapperFrame.footer.placeholder).toContain('No direct input on contract summary');
    expect(views.steer('hello wrapper')).toBe(false);
    expect(steerCalls).toHaveLength(0);
    expect(ownerReplyCalls).toBe(0);

    const wrapperBodyText = wrapperFrame.body(30).map(lineToText).join('\n');
    expect(wrapperBodyText).toContain('Planning verification steps');
    expect(wrapperBodyText).toContain('Steps (0/2 done)');
    expect(wrapperBodyText).toContain('Active daemon agents');
    expect(wrapperBodyText).toContain('Recent daemon activity');
    expect(wrapperBodyText).toContain('Outlined 2 implementation steps');

    // Clicking the rendered step row inside `general` opens the daemon child tab
    const wrapperLines = wrapperFrame.body(30).map(lineToText);
    const researchRowIndex = wrapperLines.findIndex((line) => line.includes('Inspect server') && line.includes('claude-sonnet-4-5'));
    expect(researchRowIndex).toBeGreaterThanOrEqual(0);
    const headerRows = views.headerRows();
    views.handleMouse({ type: 'mouse', button: 0, action: 'press', row: headerRows + researchRowIndex, col: 10 });
    views.handleMouse({ type: 'mouse', button: 0, action: 'release', row: headerRows + researchRowIndex, col: 10 });
    expect(views.focus.current).toEqual({ kind: 'agent', id: 'agent-research-1' });

    // 3. Daemon child thread view renders telemetry strip, current activity, and rolling recent activity feed
    const childFrame = views.frame(120)!;
    expect(childFrame.footer.placeholder).toContain('nudges it on the daemon');
    const childBody = childFrame.body(30).map(lineToText).join('\n');
    expect(childBody).toContain('executing-tool');
    expect(childBody).toContain('claude-sonnet-4-5');
    expect(childBody).toContain('7 tools');
    expect(childBody).toContain('3 turns');
    expect(childBody).toContain('5 read / 2 changed');
    expect(childBody).toContain('read src/server.ts');
    expect(childBody).toContain('Recent activity');
    expect(childBody).toContain('glob src/**/*.ts');
    expect(childBody).toContain('read src/auth.ts');

    // 4. Async steer routes through deps.steer (never replyToOwner) and queues the steer visibly
    expect(views.steer('check token expiry too')).toBe(true);
    expect(steerCalls).toEqual([{ id: 'agent-research-1', text: 'check token expiry too' }]);
    expect(ownerReplyCalls).toBe(0);
    await Promise.resolve();
    const afterSteerFrame = views.frame(120)!;
    expect(afterSteerFrame.footer.notice?.text).toContain('Sent to research · server');
    expect(afterSteerFrame.body(30).map(lineToText).join('\n')).toContain('check token expiry too');

    // 5. Async stop (ctrl+x twice) routes through deps.killAgent
    views.pressStop();
    expect(views.focus.stopArmed()).toBe(true);
    expect(killCalls).toHaveLength(0);
    views.pressStop();
    expect(killCalls).toEqual(['agent-research-1']);
    await Promise.resolve();
    expect(views.frame(120)!.footer.notice?.text).toContain('Stopped research · server');

    // 6. When wrapper enters needs-you / plan-waiting without local contractRunner/contract, it reappears in tabs
    //    but keeps direct input disabled and NEVER falls through to deps.steer (B-1 + B-8).
    wrapper = makeDelegatedWrapperRecord({
      delegatedRun: { ...wrapper.delegatedRun!, state: 'needs-you' },
    });
    expect(views.focus.sessions().map((s) => s.name)).toEqual(['main', 'general', 'planner', 'research · server']);
    expect(views.focus.breadcrumb().map((t) => views.focus.nameOf(t))).toEqual(['main', 'general', 'research · server']);
    views.escape();
    expect(views.focus.current).toEqual({ kind: 'agent', id: 'agent-wrapper-1' });
    const needsYouFrame = views.frame(120)!;
    expect(needsYouFrame.footer.disabledReason).toBe('Waiting on you in Work — open Ctrl+G then m → Work and agents to answer or approve.');
    expect(needsYouFrame.footer.placeholder).toBe('Waiting on you in Work — open Ctrl+G then m → Work and agents to answer or approve.');
    expect(views.inputDisabled()).toBe(true);
    const steerCallsBefore = steerCalls.length;
    expect(views.steer('yes approve')).toBe(false);
    expect(steerCalls).toHaveLength(steerCallsBefore);
    expect(ownerReplyCalls).toBe(0);

    // Typing into the disabled delegated wrapper is intercepted cleanly (B-8)
    const routeState = {
      controls: views,
      prompt: '',
      cursorPos: 0,
      commandMode: false,
      saveUndoState: () => {},
      requestRender: () => {},
    };
    expect(handleSessionViewToken(routeState, { type: 'text', value: 'x' })).toBe(true);
    expect(routeState.prompt).toBe('');
    expect(views.frame(120)!.footer.disabledReason).toBe('Waiting on you in Work — open Ctrl+G then m → Work and agents to answer or approve.');

    // B-6: Clicking top or bottom blank padding rows when scrolled must not click off-screen blocks
    const smallHeight = 6;
    const initialBody = views.frame(120)!.body(smallHeight);
    expect(initialBody).toHaveLength(smallHeight);
    views.scroll(3);
    views.frame(120)!.body(smallHeight);
    const padHeaderRows = views.headerRows();
    // Top blank padding row (row = padHeaderRows) and bottom blank padding row (row = padHeaderRows + smallHeight - 1)
    views.handleMouse({ type: 'mouse', button: 0, action: 'press', row: padHeaderRows, col: 10 });
    views.handleMouse({ type: 'mouse', button: 0, action: 'release', row: padHeaderRows, col: 10 });
    expect(views.focus.current).toEqual({ kind: 'agent', id: 'agent-wrapper-1' });
    views.handleMouse({ type: 'mouse', button: 0, action: 'press', row: padHeaderRows + smallHeight - 1, col: 10 });
    views.handleMouse({ type: 'mouse', button: 0, action: 'release', row: padHeaderRows + smallHeight - 1, col: 10 });
    expect(views.focus.current).toEqual({ kind: 'agent', id: 'agent-wrapper-1' });

    // 7. Finished daemon child stays inspectable when focused and does not snap back to main
    expect(views.open({ kind: 'agent', id: 'agent-research-1' })).toBe(true);
    fleetNodes = [];
    wrapper = makeDelegatedWrapperRecord({ status: 'completed', completedAt: 50_000, delegatedRun: { ...wrapper.delegatedRun!, state: 'done', activeChildren: [] } });
    now = 51_000;
    const finishedFrame = views.frame(120);
    expect(finishedFrame).not.toBeNull();
    expect(views.focus.current).toEqual({ kind: 'agent', id: 'agent-research-1' });
    expect(finishedFrame!.footer.placeholder).toContain('has finished');
    expect(renderCount).toBeGreaterThan(0);
    views.dispose();
  });

  test('work-tree-model and work-tree-render attach agentId to daemon child and matched step beads so Enter and click open the child tab', () => {
    const wrapper = makeDelegatedWrapperRecord();
    const childNode = makeDaemonChildNode();
    const turn = buildTurnModel({
      messages: [
        { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'agent', arguments: { mode: 'spawn', task: wrapper.task } }] },
        { role: 'tool', callId: 'c1', content: JSON.stringify({ agentId: wrapper.id }), outcome: 'ok' },
      ],
      offset: 0,
      unit: { kind: 'turn', start: 0, end: 1, headIndex: 0 },
      sources: {
        agent: (id) => (id === wrapper.id
          ? {
              id: wrapper.id,
              name: wrapper.template,
              task: wrapper.task,
              status: 'running',
              startedAt: wrapper.startedAt,
              toolCallCount: 0,
              messages: [],
              progress: wrapper.progress,
              delegatedWorkId: wrapper.delegatedWorkId,
              delegatedRun: wrapper.delegatedRun,
              daemonChildren: [childNode],
            }
          : null),
        now: () => 42_000,
      },
      collapse: new Map(),
      streamingIndex: -1,
    });

    const rendered = renderTurn(turn, {
      width: 120,
      glyphSet: 'rounded',
      focusId: null,
      lineNumberMode: 'off',
      collapseThreshold: 20,
      collapseState: new Map(),
      isNavigableSystem: () => false,
      frame: 0,
    });

    const stepServerBlock = rendered.blocks.find((b) => b.workTree?.id.endsWith('step:u-server'));
    const stepIntegBlock = rendered.blocks.find((b) => b.workTree?.id.endsWith('step:u-integ'));
    const daemonChildBlock = rendered.blocks.find((b) => b.workTree?.id.endsWith('daemon:agent-research-1'));
    expect(stepServerBlock?.workTree?.agentId).toBe('agent-research-1');
    expect(stepIntegBlock?.workTree?.agentId).toBe('agent-integ-1');
    expect(daemonChildBlock?.workTree?.agentId).toBe('agent-research-1');

    // Keyboard Enter in work tree opens the matched daemon child tab
    const openedByKey: string[] = [];
    const handledKey = handleWorkTreeToken(
      {
        conversationManager: {
          workTree: {
            focused: true,
            focusBlock: () => stepServerBlock,
            enter: () => true,
            leave: () => {},
            move: () => {},
            act: () => {},
          } as never,
        },
        enterMatch: false,
        anchorLine: 0,
        scrollTop: 0,
        viewportHeight: 30,
        scroll: () => {},
        requestRender: () => {},
        onCopied: () => {},
        openAgent: (agentId) => {
          openedByKey.push(agentId);
          return true;
        },
      },
      { type: 'key', name: 'enter', logicalName: 'enter', ctrl: false, shift: false, meta: false },
      () => {},
    );
    expect(handledKey).toBe(true);
    expect(openedByKey).toEqual(['agent-research-1']);

    // Mouse click on the daemon child bead opens its agent tab
    const openedByMouse: Array<{ kind: 'agent' | 'process'; id: string }> = [];
    const routes = createFeedTokenRoutes({ openIndicator: () => {}, mouseRowOffset: 0 });
    const clickRow = 2 + (30 - rendered.lines.length) + daemonChildBlock!.startLine;
    const mouseState = {
      openSessionView: (target: { kind: 'agent' | 'process'; id: string }) => {
        openedByMouse.push(target);
        return true;
      },
      conversationManager: {
        getBlockRegistry: () => rendered.blocks,
        workTree: { leave: () => {} },
        toggleCollapseAtLine: () => -1,
      } as never,
      selection: {
        startSelection: () => {},
        extendSelection: () => {},
        endSelection: () => {},
        clearSelection: () => {},
      } as never,
      mouseDownRow: clickRow,
      mouseDownCol: 10,
      scrollTop: 0,
      viewportHeight: 30,
      lineCount: rendered.lines.length,
      scroll: () => {},
      requestRender: () => {},
      handlePaste: () => {},
      handleCopy: () => {},
    };
    routes.handleMouseToken(mouseState, { type: 'mouse', button: 0, action: 'release', row: clickRow, col: 10 });
    expect(openedByMouse).toEqual([{ kind: 'agent', id: 'agent-research-1' }]);
  });

  test('status-line renders clickable [key] agents (N) and stalled warning pill, degrades keycap first on narrow widths, and countActiveAgentsAndStalled deduplicates accurately', () => {
    const t = activeTokens();
    const wideTags: Array<{ start: number; end: number; target: StatusTarget }> = [];
    const wideLine = renderStatusLine({
      width: 140,
      asks: { chosen: 'Ask me', key: 'shift+tab' },
      background: { agents: 3, processes: 0, focused: false, agentsKey: 'f2' },
      model: 'claude-opus-4-6',
      branch: { name: 'main', changed: false },
      tagRegion: (_line, start, end, target) => { wideTags.push({ start, end, target }); },
    });
    const wideText = lineToText(wideLine);
    expect(wideText).toContain(' f2  agents (3)');
    expect(wideTags.some((tag) => tag.target === 'agents' && tag.end > tag.start)).toBe(true);

    const stalledLine = renderStatusLine({
      width: 140,
      asks: { chosen: 'Ask me', key: 'shift+tab' },
      background: { agents: 3, processes: 0, focused: false, stalledAgents: 1, agentsKey: 'f2' },
      model: 'claude-opus-4-6',
    });
    const stalledText = lineToText(stalledLine);
    expect(stalledText).toContain(' f2  agents (3 · 1 stalled)');
    const stalledIdx = stalledText.indexOf('agents (3 · 1 stalled)');
    expect(stalledLine[stalledIdx]?.fg).toBe(t.warning);
    expect(stalledLine[stalledIdx]?.bold).toBe(true);

    // Stage 1 drop on narrower terminal: drops keycap first while keeping `◐ agents (3)`
    const mediumLine = renderStatusLine({
      width: 82,
      asks: { chosen: 'Ask me', key: 'shift+tab' },
      background: { agents: 3, processes: 0, focused: false, agentsKey: 'f2' },
      model: 'claude-opus-4-6',
      branch: { name: 'feature/daemon-tabs', changed: true },
      context: { usedTokens: 40_000, windowTokens: 200_000, compactFraction: 0.8 },
    });
    const mediumText = lineToText(mediumLine);
    expect(mediumText).toContain('◐ agents (3)');
    expect(mediumText).not.toContain(' f2 ');

    // Stage 2 drop: stalled warning outlasts model, while non-stalled pill drops before model
    const tightNormal = lineToText(renderStatusLine({
      width: 68,
      asks: { chosen: 'Ask me', key: 'shift+tab' },
      background: { agents: 2, processes: 0, focused: false, stalledAgents: 0, agentsKey: 'f2' },
      model: 'claude-opus-4-6',
    }));
    const tightStalled = lineToText(renderStatusLine({
      width: 68,
      asks: { chosen: 'Ask me', key: 'shift+tab' },
      background: { agents: 2, processes: 0, focused: false, stalledAgents: 1, agentsKey: 'f2' },
      model: 'claude-opus-4-6',
    }));
    expect(tightNormal).toContain('model claude-opus-4-6');
    expect(tightNormal).not.toContain('agents (2)');
    expect(tightStalled).toContain('◐ agents (2 · 1 stalled)');

    // Active + stalled counting deduplicates across local, runtime, fleetNodes, and delegated children
    const wrapper = makeDelegatedWrapperRecord();
    const counts = countActiveAgentsAndStalled({
      localAgents: [wrapper],
      runtimeAgents: [{ id: wrapper.id }],
      fleetNodes: [
        makeDaemonChildNode({ id: 'agent-research-1', state: 'stalled', stall: { since: 10_000, quietForMs: 120_000 } }),
        makeDaemonChildNode({ id: 'agent-planner-1', state: 'thinking', raw: { contractRole: 'planner' } }),
        makeDaemonChildNode({ id: 'owner-synthetic', state: 'thinking', raw: { contractRole: 'owner' } }),
      ],
    });
    // Unique active: agent-wrapper-1 + agent-research-1 + agent-planner-1 (owner-synthetic excluded)
    expect(counts).toEqual({ activeCount: 3, stalledCount: 1 });

    // B-7: Narrow restore pass restores agents pill (ahead of model when stalled) once a later drop frees space
    const restoredStalled = lineToText(renderStatusLine({
      width: 58,
      asks: {
        chosen: 'Jev',
        inForce: 'Ask',
        key: 'shift+tab',
        failure: true,
        because: 'decision model timed out on gateway',
      },
      background: { agents: 2, processes: 0, focused: false, stalledAgents: 1, agentsKey: 'f2' },
      model: 'claude-opus-4-6',
    }));
    expect(restoredStalled).toContain('◐ agents (2 · 1 stalled)');
  });

  test('stripped fleet.snapshot wire shape keeps planner clickable during planning, local non-AgentManager nodes steer locally, and failed async kill clears stopping', async () => {
    // B-3: Planning phase (steps.length === 0) with stripped fleet.snapshot wire shape (no node.raw)
    const planningRun = extractDelegatedWorkRunView('work-plan-1', 'running', {
      contractId: 'contract-plan-1',
      status: 'planning',
      planningPhase: 'Inspecting repository structure',
      steps: [],
      activeChildren: [
        {
          id: 'agent-planner-wire-1',
          label: 'planner',
          role: 'planner',
          model: 'claude-sonnet-4-5',
          state: 'thinking',
          activity: 'Inspecting repository structure',
          startedAt: 10_000,
        },
      ],
    });
    const planningTurn = buildTurnModel({
      messages: [
        { role: 'assistant', content: '', toolCalls: [{ id: 'c-plan', name: 'agent', arguments: { mode: 'spawn', task: 'Plan migration' } }] },
        { role: 'tool', callId: 'c-plan', content: JSON.stringify({ agentId: 'wrapper-plan-1' }), outcome: 'ok' },
      ],
      offset: 0,
      unit: { kind: 'turn', start: 0, end: 1, headIndex: 0 },
      sources: {
        agent: (id) => (id === 'wrapper-plan-1'
          ? {
              id: 'wrapper-plan-1',
              name: 'general',
              task: 'Plan migration',
              status: 'running',
              startedAt: 9_000,
              toolCallCount: 0,
              messages: [],
              delegatedWorkId: 'work-plan-1',
              delegatedRun: planningRun,
              // Real wire shape where fleet.snapshot has no matching daemonChildren yet
              daemonChildren: undefined,
            }
          : null),
        now: () => 15_000,
      },
      collapse: new Map(),
      streamingIndex: -1,
    });
    const renderedPlanning = renderTurn(planningTurn, {
      width: 120,
      glyphSet: 'rounded',
      focusId: null,
      lineNumberMode: 'off',
      collapseThreshold: 20,
      collapseState: new Map(),
      isNavigableSystem: () => false,
      frame: 0,
    });
    const plannerBead = renderedPlanning.blocks.find((b) => b.workTree?.id.endsWith('daemon:agent-planner-wire-1'));
    expect(plannerBead?.workTree?.agentId).toBe('agent-planner-wire-1');

    // Stripped wire node in daemonChildren must not produce duplicate planner beads
    const strippedWireNode: ProcessNode = {
      ...makeDaemonChildNode({ id: 'agent-planner-wire-1', label: 'planner', state: 'thinking' }),
      raw: undefined,
    };
    const dedupTurn = buildTurnModel({
      messages: [
        { role: 'assistant', content: '', toolCalls: [{ id: 'c-plan-2', name: 'agent', arguments: { mode: 'spawn', task: 'Plan migration' } }] },
        { role: 'tool', callId: 'c-plan-2', content: JSON.stringify({ agentId: 'wrapper-plan-1' }), outcome: 'ok' },
      ],
      offset: 0,
      unit: { kind: 'turn', start: 0, end: 1, headIndex: 0 },
      sources: {
        agent: (id) => (id === 'wrapper-plan-1'
          ? {
              id: 'wrapper-plan-1',
              name: 'general',
              task: 'Plan migration',
              status: 'running',
              startedAt: 9_000,
              toolCallCount: 0,
              messages: [],
              delegatedWorkId: 'work-plan-1',
              delegatedRun: planningRun,
              daemonChildren: [strippedWireNode],
            }
          : null),
        now: () => 15_000,
      },
      collapse: new Map(),
      streamingIndex: -1,
    });
    const renderedDedup = renderTurn(dedupTurn, {
      width: 120,
      glyphSet: 'rounded',
      focusId: null,
      lineNumberMode: 'off',
      collapseThreshold: 20,
      collapseState: new Map(),
      isNavigableSystem: () => false,
      frame: 0,
    });
    const plannerBeads = renderedDedup.blocks.filter((b) => b.workTree?.agentId === 'agent-planner-wire-1');
    expect(plannerBeads).toHaveLength(1);

    // B-4: createDaemonFleetActions routes local non-AgentManager nodes (`acp-agent`, local `observed-external`) to localSteer
    const localSteerCalls: Array<{ id: string; text: string }> = [];
    const daemonInvokes: Array<{ method: string; id: string }> = [];
    const localAcpNode: ProcessNode = {
      ...makeDaemonChildNode({ id: 'acp-local-1', kind: 'acp-agent', label: 'codex' }),
      raw: undefined,
    };
    const remoteAgentNode: ProcessNode = {
      ...makeDaemonChildNode({ id: 'daemon-remote-1', kind: 'agent', label: 'worker' }),
      raw: undefined,
    };
    const actions = createDaemonFleetActions({
      hasLocalAgent: () => false,
      hasLocalNode: (id) => id === 'acp-local-1',
      localSteer: (id, text) => {
        localSteerCalls.push({ id, text });
        return { queued: true, messageId: 'local-msg-1' };
      },
      localKill: () => [],
      fleetNodes: () => [localAcpNode, remoteAgentNode],
      daemonVerbs: {
        probe: () => ({ available: true, baseUrl: 'http://127.0.0.1:0', token: 'test-token' }),
        invoke: async <T>(method: string, params: Record<string, unknown>) => {
          daemonInvokes.push({ method, id: String(params['id'] ?? '') });
          return { queued: true, messageId: 'remote-msg-1' } as T;
        },
      },
    });
    const localResult = actions.steer('acp-local-1', 'focus on tests');
    expect(localResult).toEqual({ queued: true, messageId: 'local-msg-1' });
    expect(localSteerCalls).toEqual([{ id: 'acp-local-1', text: 'focus on tests' }]);
    expect(daemonInvokes).toHaveLength(0);

    const remoteResult = await actions.steer('daemon-remote-1', 'check logs');
    expect(remoteResult).toEqual({ queued: true, messageId: 'remote-msg-1' });
    expect(daemonInvokes).toEqual([{ method: 'fleet.steer', id: 'daemon-remote-1' }]);

    // B-5: WorkBoardModal clears stopping state when async kill resolves to []
    let resolveKill!: (value: readonly string[]) => void;
    const boardNode: ProcessNode = {
      ...makeDaemonChildNode({ id: 'daemon-stop-fail-1', label: 'worker-fail', state: 'thinking' }),
      raw: undefined,
    };
    const otherNode: ProcessNode = {
      ...makeDaemonChildNode({ id: 'daemon-stop-other-2', label: 'worker-other', state: 'thinking' }),
      raw: undefined,
    };
    const modal = new WorkBoardModal({
      sources: { nodes: () => [boardNode, otherNode], now: () => 42_000 },
      requestRender: () => {},
      tickMs: 0,
      confirm: async () => true,
      kill: () => new Promise<readonly string[]>((resolve) => { resolveKill = resolve; }),
    });
    const host = { close: () => {}, push: () => {}, top: () => modal, modals: () => [modal] } as never;
    modal.handleToken({ type: 'text', value: 's' }, host);
    await Promise.resolve();
    // Move cursor off worker-fail so the selection highlight does not mask its status dot color
    modal.handleToken({ type: 'text', value: 'j' }, host);
    const tokens = activeTokens();
    const rowDotFg = (lines: readonly Line[]): string | undefined => {
      const rowLine = lines.find((line) => lineToText(line).includes('worker-fail') && lineToText(line).includes('●'));
      return rowLine?.find((cell) => cell.char === '●')?.fg;
    };
    const whileStopping = modal.render(120, 30);
    expect(rowDotFg(whileStopping.lines)).toBe(tokens.warning);
    resolveKill([]);
    await Promise.resolve();
    await Promise.resolve();
    const afterFailedStop = modal.render(120, 30);
    expect(rowDotFg(afterFailedStop.lines)).toBe(tokens.success);
    expect(modal.status?.text).toContain('could not be stopped');
    modal.onClose();
  });
});
