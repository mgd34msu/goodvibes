import { Database } from 'bun:sqlite';
import { PassThrough } from 'node:stream';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { createInitialClientState, type GoodVibesClient } from '@goodvibes/client-runtime';
import type { ApprovalRecord, EventEnvelope, MessageRecord, SessionRecord } from '@goodvibes/contracts';
import { startDaemon } from '@goodvibes/daemon';
import { createBuiltinCoreTools, McpToolPinStore, ToolRegistry } from '@goodvibes/tools-core';
import { runCli } from './cli.ts';
import { parseCliArgs } from './cli-args.ts';
import { handleDaemonManagementCommand } from './cli-management-commands.ts';
import { handleMcpSubcommand, repinMcpServerOffline } from './cli-mcp-commands.ts';
import { buildSlashCommandMap, createBuiltinSlashCommands, type SlashCommandContext } from './commands.ts';
import { NativeConversationIntakeJournal } from './intake-journal.ts';
import { installSshToolOverrides, type SshToolShimClient } from './ssh-remote.ts';
import { handleExtendedSubcommand, handleServiceSubcommand, readHiddenSecretFromTty } from './subcommands.ts';
import { loadCliHistory, TypedHistory } from './prompt-history.ts';
import { appendZeroWidthCluster, MAX_TERMINAL_DIMENSION } from './tui/cell-grid.ts';
import { ComposerBuffer } from './tui/composer.ts';
import { TerminalInputDecoder, TuiCompositor } from './tui/compositor.ts';
import { renderMermaidBlock } from './tui/mermaid.ts';
import { placeDisplayText } from './tui/sequence-diagram.ts';
import { OscPaletteFilter, probeTerminalPalette, sweepPaletteReplies, type OscReplyEvent } from './tui/palette-probe.ts';
import { renderMarkdownAnsi } from './tui/renderer.ts';
import { runFullScreenTuiSession, type FullScreenTuiController } from './tui/session-loop.ts';
import { CHANGES_OVER_SSH, MODULE_SWITCH_OVER_SSH } from './tui/setting-switches.ts';
import { MAX_HIGHLIGHT_INPUT_CHARS, SyntaxHighlighter } from './tui/syntax-highlighter.ts';
import { resolveTuiTheme } from './tui/themes.ts';
import { stripAnsi } from './tui/width.ts';
import { paintWorkTree } from './tui/work-tree.ts';
import { isLine } from './tui/wrap-cache.ts';

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

async function flushMicrotasks(count = 6): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    await Promise.resolve();
  }
}

function makeFakeSession(id: string, title = 'Test Session', driverId: SessionRecord['driverId'] = 'native'): SessionRecord {
  const now = Date.now();
  return {
    id,
    projectId: 'proj-1',
    title,
    driverId,
    model: 'gpt-5',
    status: 'idle',
    activeTurnId: null,
    createdAt: now,
    updatedAt: now,
  };
}

function makeFakeApproval(id: string, sessionId: string, overrides?: Partial<ApprovalRecord>): ApprovalRecord {
  return {
    id,
    sessionId,
    turnId: 'turn-1',
    callId: `call-${id}`,
    toolName: 'exec',
    riskClass: 'exec',
    summary: 'Execute shell command',
    detail: 'echo safe',
    scopes: ['once', 'session', 'workspace', 'always'],
    status: 'pending',
    createdAt: Date.now(),
    ...overrides,
  };
}

type MockClientState = ReturnType<typeof createInitialClientState>;

function createMockTuiClient(
  initialState: MockClientState,
  onCall: (method: string, params: Record<string, unknown>) => Promise<unknown>,
) {
  let state: MockClientState = initialState;
  const stateListeners = new Set<(s: MockClientState) => void>();
  const eventListeners = new Set<(e: EventEnvelope) => void>();
  const calls: Array<{ readonly method: string; readonly params: Record<string, unknown> }> = [];

  const setState = (next: MockClientState): void => {
    state = next;
    for (const fn of stateListeners) fn(state);
  };

  const emitEvent = (env: EventEnvelope): void => {
    for (const fn of eventListeners) fn(env);
  };

  const client = {
    getState: () => state,
    subscribeState: (fn: (s: MockClientState) => void) => {
      stateListeners.add(fn);
      return () => { stateListeners.delete(fn); };
    },
    subscribeEvents: (fn: (e: EventEnvelope) => void) => {
      eventListeners.add(fn);
      return () => { eventListeners.delete(fn); };
    },
    call: async <T>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
      calls.push({ method, params });
      return (await onCall(method, params)) as T;
    },
    loadSessionDetail: async (sessionId: string) => {
      calls.push({ method: 'session.get', params: { sessionId } });
      const res = (await onCall('session.get', { sessionId })) as {
        session?: SessionRecord;
        messages?: MockClientState['messagesBySession'][string];
      };
      if (res?.messages) {
        setState({
          ...state,
          messagesBySession: { ...state.messagesBySession, [sessionId]: res.messages },
        });
      }
      return res ?? {};
    },
    wholeMessage: async (message: MessageRecord) => message,
  } as unknown as GoodVibesClient;

  return { client, calls, setState, emitEvent };
}

function gridText(ctrl: FullScreenTuiController): string {
  const frame = ctrl.getLastFrame();
  if (!frame) return '';
  return frame.grid.cells.map((row) => row.map((c) => c.char).join('')).join('\n');
}

describe('CLI & TUI surface hardening and isolation', () => {
  test('HIGH-3: full-screen TUI single-key approvals reject unbracketed paste bursts and enforce scope confirm arming delay', async () => {
    const dir = makeTmp('gv-tui-burst-');
    const sess = makeFakeSession('s-burst');
    const approval = makeFakeApproval('app-burst-1', sess.id);
    let fakeNow = 10_000;
    const nowSpy = spyOn(Date, 'now').mockImplementation(() => fakeNow);
    try {
      const { client, calls } = createMockTuiClient(
        {
          ...createInitialClientState(),
          connection: 'connected',
          sessions: [sess],
          messagesBySession: { [sess.id]: [] },
          approvals: [approval],
        },
        async () => ({}),
      );

      let ctrl: FullScreenTuiController | undefined;
      let readyResolve!: () => void;
      const readyPromise = new Promise<void>((r) => { readyResolve = r; });

      const loopPromise = runFullScreenTuiSession({
        client,
        cwd: dir,
        dataDir: dir,
        cliVersion: '4.0.0-test',
        initialSession: sess,
        initialAgentPaneOpen: false,
        initialThemeId: 'plain',
        initialModeOverride: undefined,
        noColor: true,
        quiet: false,
        verbose: false,
        toolCount: 4,
        initialHistory: [],
        commands: createBuiltinSlashCommands(),
        slashMap: buildSlashCommandMap(createBuiltinSlashCommands()),
        getEffectiveTheme: () => resolveTuiTheme('plain'),
        executeLine: async () => {},
        writeStdout: () => {},
        getSize: () => ({ cols: 100, rows: 30 }),
        subscribeStdin: () => () => {},
        paletteProbeTimeoutMs: 1,
        onReadyController: (c) => { ctrl = c; readyResolve(); },
      });
      await readyPromise;

      // Advance past 600ms approval grace window
      fakeNow += 1_000;

      // Unbracketed pastes starting with y / w / a MUST NOT trigger approval.resolve
      ctrl!.feedInput('yes, fix that');
      await flushMicrotasks();
      expect(calls.some((c) => c.method === 'approval.resolve')).toBe(false);
      expect(gridText(ctrl!)).toContain('yes, fix that');

      // Clear composer and test `"www.example.com"`
      ctrl!.feedInput('\x15');
      fakeNow += 500;
      ctrl!.feedInput('www.example.com');
      await flushMicrotasks();
      expect(calls.some((c) => c.method === 'approval.resolve')).toBe(false);
      expect(gridText(ctrl!)).toContain('www.example.com');

      // Clear composer and test `"aaa"`
      ctrl!.feedInput('\x15');
      fakeNow += 500;
      ctrl!.feedInput('aaa');
      await flushMicrotasks();
      expect(calls.some((c) => c.method === 'approval.resolve')).toBe(false);

      // Clear composer and test explicit 2-step `w` confirmation with minimum arming delay
      ctrl!.feedInput('\x15');
      fakeNow += 500;
      ctrl!.feedInput('w'); // step 1: arms confirmation at fakeNow
      await flushMicrotasks();
      expect(calls.some((c) => c.method === 'approval.resolve')).toBe(false);

      // Second `w` only 150ms later (< 250ms minimum delay) MUST NOT confirm
      fakeNow += 150;
      ctrl!.feedInput('w');
      await flushMicrotasks();
      expect(calls.some((c) => c.method === 'approval.resolve')).toBe(false);

      // Second `w` after >= 250ms confirms persistent workspace scope, once no more of it comes as from a key held down
      fakeNow += 200;
      ctrl!.feedInput('w');
      const givenUpAt = performance.now() + 5_000;
      while (!calls.some((c) => c.method === 'approval.resolve') && performance.now() < givenUpAt) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      const resolveCall = calls.find((c) => c.method === 'approval.resolve');
      expect(resolveCall?.params).toEqual({
        approvalId: 'app-burst-1',
        approved: true,
        scope: 'workspace',
      });

      ctrl!.exit();
      await loopPromise;
    } finally {
      nowSpy.mockRestore();
    }
  });

  test('HIGH-4: TUI [d] Approval Details modal wraps before slicing so tails of long single-line commands scroll into view', async () => {
    const dir = makeTmp('gv-tui-detail-');
    const sess = makeFakeSession('s-detail');
    const longSingleLineCmd = `${'echo padding_flag_value '.repeat(55)}; echo TAIL_PAYLOAD_SENTINEL`;
    const approval = makeFakeApproval('app-detail-1', sess.id, { detail: longSingleLineCmd });

    const { client } = createMockTuiClient(
      {
        ...createInitialClientState(),
        connection: 'connected',
        sessions: [sess],
        messagesBySession: { [sess.id]: [] },
        approvals: [approval],
      },
      async () => ({}),
    );

    let ctrl: FullScreenTuiController | undefined;
    let readyResolve!: () => void;
    const readyPromise = new Promise<void>((r) => { readyResolve = r; });

    const loopPromise = runFullScreenTuiSession({
      client,
      cwd: dir,
      dataDir: dir,
      cliVersion: '4.0.0-test',
      initialSession: sess,
      initialAgentPaneOpen: false,
      initialThemeId: 'plain',
      initialModeOverride: undefined,
      noColor: true,
      quiet: false,
      verbose: false,
      toolCount: 4,
      initialHistory: [],
      commands: createBuiltinSlashCommands(),
      slashMap: buildSlashCommandMap(createBuiltinSlashCommands()),
      getEffectiveTheme: () => resolveTuiTheme('plain'),
      executeLine: async () => {},
      writeStdout: () => {},
      getSize: () => ({ cols: 80, rows: 24 }),
      subscribeStdin: () => () => {},
      paletteProbeTimeoutMs: 1,
      onReadyController: (c) => { ctrl = c; readyResolve(); },
    });
    await readyPromise;

    ctrl!.feedInput('d');
    await flushMicrotasks();
    const initialText = gridText(ctrl!);
    expect(initialText).toContain('What You Are Asked');
    expect(initialText).not.toContain('TAIL_PAYLOAD_SENTINEL');
    expect(initialText).toContain('↑↓ scroll');

    // Scroll down via mouse wheel & PageDown / End to reach the tail of the single-line command
    ctrl!.feedInput('\x1b[<65;40;12M'); // wheel down
    ctrl!.feedInput('\x1b[F'); // End
    await flushMicrotasks();
    const scrolledText = gridText(ctrl!);
    expect(scrolledText).toContain('TAIL_PAYLOAD_SENTINEL');

    ctrl!.exit();
    await loopPromise;
  });

  test('HIGH-5 & HIGH-6: --ssh locks ToolRegistry fail-closed, blocks local modals/modules/git, and keeps /undo & /retry from overwriting local files', async () => {
    // 1. ToolRegistry locks fail-closed after installSshToolOverrides
    const reg = new ToolRegistry();
    reg.registerAll(createBuiltinCoreTools());
    const stubSsh = {
      target: { destination: 'dev@remote.example', remotePath: '/srv/app' },
      invokeTool: async () => ({ ok: true }),
    } as unknown as SshToolShimClient;
    installSshToolOverrides(reg, stubSsh);
    const sampleTool = reg.get('todo')!;
    expect(() =>
      reg.register({
        ...sampleTool,
        name: 'browser_open',
        description: 'local browser',
        riskClass: 'network',
      }),
    ).toThrow(/Refused registering local tool/);
    expect(() =>
      reg.register({
        ...sampleTool,
        name: 'exec',
        description: 'overwrite exec locally',
        riskClass: 'exec',
      }),
    ).toThrow(/Refused registering local tool/);
    expect(() =>
      reg.registerModuleTool({
        name: 'workflow_run',
        description: 'local workflow',
        riskClass: 'exec',
        inputSchema: sampleTool.inputSchema,
        execute: async () => ({ ok: true, output: '' }),
      }),
    ).toThrow(/Refused registering module tool/);

    // 2. Slash commands enforce --ssh isolation & restoreWorkspace: false on /undo and /retry
    const slashMap = buildSlashCommandMap(createBuiltinSlashCommands());
    const rpcCalls: Array<{ readonly method: string; readonly params: Record<string, unknown> }> = [];
    const sess = makeFakeSession('s-ssh');
    const msgs = [
      { id: 'm1', sessionId: sess.id, role: 'user' as const, content: 'first', deliveryState: 'sent' as const, createdAt: 1, updatedAt: 1 },
      { id: 'm2', sessionId: sess.id, role: 'assistant' as const, content: 'ok', deliveryState: 'sent' as const, createdAt: 2, updatedAt: 2 },
      { id: 'm3', sessionId: sess.id, role: 'user' as const, content: 'second', deliveryState: 'sent' as const, createdAt: 3, updatedAt: 3 },
    ];
    const { client } = createMockTuiClient(
      {
        ...createInitialClientState(),
        connection: 'connected',
        sessions: [sess],
        messagesBySession: { [sess.id]: msgs },
      },
      async (method, params) => {
        rpcCalls.push({ method, params });
        if (method === 'session.get') return { session: sess, messages: msgs };
        if (method === 'session.rewind') return { removedMessages: 1, workspaceRestored: false };
        return {};
      },
    );
    let out = '';
    const sshCtx: SlashCommandContext = {
      client,
      sessionId: sess.id,
      projectId: 'proj-1',
      cwd: process.cwd(),
      sshActive: true,
      nextCheckpointNum: () => 1,
      write: (s) => { out += s; },
      toggleAgentPane: () => false,
      setSessionId: () => {},
      setTheme: () => {},
      openWorkspaceModal: async (k) => { rpcCalls.push({ method: `modal:${k}`, params: {} }); },
      exit: () => {},
    };

    await slashMap.get('modules')!.run(['enable', 'mod-browser'], sshCtx);
    await slashMap.get('settings')!.run(['set', 'modules.enabled', '["mod-browser"]'], sshCtx);
    await slashMap.get('diff')!.run([], sshCtx);
    await slashMap.get('changes')!.run([], sshCtx);
    await slashMap.get('mcp')!.run([], sshCtx);
    await slashMap.get('mcp')!.run(['remove', 'srv1'], sshCtx);
    await expect(slashMap.get('browser')!.run(['open', 'https://example.com'], sshCtx)).rejects.toThrow(/--ssh/);
    expect(rpcCalls.some((c) => c.method === 'modules.setEnabled')).toBe(false);
    expect(rpcCalls.some((c) => c.method === 'settings.set')).toBe(false);
    expect(rpcCalls.some((c) => c.method.startsWith('git.'))).toBe(false);
    expect(rpcCalls.some((c) => c.method.startsWith('mcp.'))).toBe(false);
    expect(rpcCalls.some((c) => c.method === 'modal:changes' || c.method === 'modal:mcp')).toBe(false);
    expect(out).toContain(MODULE_SWITCH_OVER_SSH);
    expect(out).toContain(CHANGES_OVER_SSH);

    await slashMap.get('undo')!.run([], sshCtx);
    await slashMap.get('retry')!.run(['retry prompt'], sshCtx);
    const takenBack = rpcCalls.filter(({ method }) => method === 'session.rewind' || method === 'turn.resend');
    expect(takenBack.map(({ method, params }) => [method, params['restoreWorkspace']])).toEqual([['session.rewind', false], ['turn.resend', false]]);

    // 3. Full-screen TUI refuses local workspace modals and skips local refreshGitDirty while sshActive
    const dir = makeTmp('gv-tui-ssh-');
    const tuiCalls: Array<{ readonly method: string; readonly params: Record<string, unknown> }> = [];
    const { client: tuiClient } = createMockTuiClient(
      {
        ...createInitialClientState(),
        connection: 'connected',
        sessions: [sess],
        messagesBySession: { [sess.id]: [] },
      },
      async (method, params) => {
        tuiCalls.push({ method, params });
        return {};
      },
    );
    let ctrl: FullScreenTuiController | undefined;
    let readyResolve!: () => void;
    const readyPromise = new Promise<void>((r) => { readyResolve = r; });
    const loopPromise = runFullScreenTuiSession({
      client: tuiClient,
      cwd: dir,
      dataDir: dir,
      cliVersion: '4.0.0-test',
      initialSession: sess,
      initialAgentPaneOpen: false,
      initialThemeId: 'plain',
      initialModeOverride: undefined,
      noColor: true,
      quiet: false,
      verbose: false,
      sshActive: true,
      toolCount: 4,
      initialHistory: [],
      commands: createBuiltinSlashCommands(),
      slashMap,
      getEffectiveTheme: () => resolveTuiTheme('plain'),
      executeLine: async () => {},
      writeStdout: () => {},
      getSize: () => ({ cols: 100, rows: 30 }),
      subscribeStdin: () => () => {},
      paletteProbeTimeoutMs: 1,
      onReadyController: (c) => { ctrl = c; readyResolve(); },
    });
    await readyPromise;

    for (const blocked of ['changes', 'mcp', 'modules', 'checkpoints', 'worktrees', 'browser', 'skills'] as const) {
      await ctrl!.openWorkspaceModal(blocked);
      await flushMicrotasks();
    }
    expect(tuiCalls.some((c) => c.method.startsWith('git.') || c.method.startsWith('mcp.') || c.method.startsWith('modules.') || c.method.startsWith('browser.') || c.method.startsWith('skills.'))).toBe(false);
    ctrl!.exit();
    await loopPromise;

    // 4. CLI refuses `-c modules.enabled=...` when `--ssh` is set
    let errText = '';
    const exitCode = await runCli({
      argv: ['--ssh', 'dev@remote.example:/srv/app', '-c', 'modules.enabled=["mod-browser"]'],
      cwd: dir,
      isTty: true,
      stdout: () => {},
      stderr: (s: string) => { errText += s; },
    });
    expect(exitCode).toBe(2);
    expect(errText).toContain('none can be switched on with --ssh');
  });

  test('MED-2: narrow approval bar wraps actions onto 2 rows at cols=50 and disables visibleApprovalId when clipped at cols=20', () => {
    const approval = makeFakeApproval('app-narrow-1', 's-1', {
      toolName: 'exec',
      riskClass: 'exec',
      summary: 'Run a very long command summary that needs wrapping and truncation indicator on narrow terminals',
      detail: 'echo 1 && echo 2 && echo 3 && echo 4 && echo 5 && echo 6 && echo 7 && echo 8 && echo 9',
    });
    const theme = resolveTuiTheme('plain');
    const composer = new ComposerBuffer([]);

    const splash = { workingDir: '/tmp', model: 'gpt-5', provider: 'native', toolCount: 4, version: '4.0.0-test', noColor: true };

    // 50-col terminal: actions wrap onto 2 rows; y/n/d/a/w all visible and clickable
    const comp50 = new TuiCompositor(() => {}, () => ({ cols: 50, rows: 24 }));
    comp50.enter();
    const frame50 = comp50.render({
      header: { driverId: 'native', permissionMode: 'ask', activeFleetCount: 0, pendingApprovals: 1, queuedCount: 0, turnRunning: false },
      splash,
      transcriptLines: ['hello'],
      composer,
      pendingApproval: approval,
      queued: [],
      fleetPaneOpen: false,
      fleetNodes: [],
      modal: null,
      theme,
      noColor: true,
    });
    expect(frame50.visibleApprovalId).toBe('app-narrow-1');
    const rendered50 = frame50.rows.join('\n');
    expect(rendered50).toContain('[y] once');
    expect(rendered50).toContain('[n] deny');
    expect(rendered50).toContain('[d] details');
    expect(rendered50).toContain('[a] this chat');
    expect(rendered50).toContain('[w] this project');
    const hitIds50 = new Set((frame50.modalHitTargets ?? []).map((h) => h.id));
    for (const k of ['y', 'a', 'w', 'n', 'd']) {
      expect(hitIds50.has(`approval:${k}:app-narrow-1`)).toBe(true);
    }

    // 20-col terminal: actions clip horizontally -> visibleApprovalId MUST be undefined
    const comp20 = new TuiCompositor(() => {}, () => ({ cols: 20, rows: 24 }));
    comp20.enter();
    const frame20 = comp20.render({
      header: { driverId: 'native', permissionMode: 'ask', activeFleetCount: 0, pendingApprovals: 1, queuedCount: 0, turnRunning: false },
      splash,
      transcriptLines: ['hello'],
      composer,
      pendingApproval: approval,
      queued: [],
      fleetPaneOpen: false,
      fleetNodes: [],
      modal: null,
      theme,
      noColor: true,
    });
    expect(frame20.visibleApprovalId).toBeUndefined();
  });

  test('MED-3: split OSC palette reply across probe timeout never leaks keystrokes and supports 8-bit C1 OSC/ST', async () => {
    // 1. 8-bit C1 OSC (`\x9d`) and 8-bit ST (`\x9c`) in both OscPaletteFilter and sweepPaletteReplies
    const filterReplies: OscReplyEvent[] = [];
    const filter = new OscPaletteFilter((r) => filterReplies.push(r));
    expect(filter.feed('x\x9d11;rgb:1111/2222/3333\x9cy\x1b]10;rgb:ffff/ffff/ffff\x9cz')).toBe('xyz');
    expect(filterReplies).toEqual([
      { kind: 'bg', hex: '#112233' },
      { kind: 'fg', hex: '#ffffff' },
    ]);

    const sweptReplies: OscReplyEvent[] = [];
    const swept = sweepPaletteReplies('p\x9d11;rgb:aaaa/bbbb/cccc\x9cq\x1b]4;1;rgb:ff/00/00\x9cr', (r) => sweptReplies.push(r));
    expect(swept.passthrough).toBe('pqr');
    expect(sweptReplies).toEqual([
      { kind: 'bg', hex: '#aabbcc' },
      { kind: 'ansi', ansiIndex: 1, hex: '#ff0000' },
    ]);

    // 2. Split OSC reply across probeTerminalPalette timeout hands off to TerminalInputDecoder without leaking `'a'`
    let listener: ((chunk: string) => void) | null = null;
    const decoder = new TerminalInputDecoder();
    const emitted: ReturnType<TerminalInputDecoder['feed']> = [];
    const probePromise = probeTerminalPalette({
      write: () => {},
      subscribeInput: (fn) => {
        listener = fn;
        return () => { listener = null; };
      },
      onPassthrough: (text) => {
        emitted.push(...decoder.feed(text));
      },
      timeoutMs: 1,
    });
    // First half of split OSC 11 reply arrives BEFORE timeout
    listener!('\x1b]11;rgb:aaaa/');
    await probePromise;
    // Second half arrives AFTER timeout -> flows through sweepPaletteReplies -> decoder
    const postSweep = sweepPaletteReplies('aaaa/aaaa\x1b\\');
    if (postSweep.passthrough) {
      emitted.push(...decoder.feed(postSweep.passthrough));
    }
    expect(emitted).toEqual([]);
  });

  test('MED-6 & MED-7: shared-daemon -c blocks admin/module prefixes and stateful OAuth/pairing commands require live daemon', async () => {
    const dir = makeTmp('gv-cli-shared-');
    const prevHome = process.env['GOODVIBES_HOME'];
    process.env['GOODVIBES_HOME'] = dir;
    try {
      // MED-7: without a live daemon, auth login/poll, mcp oauth, pair, and remote refuse cleanly
      for (const argv of [
        ['auth', 'login', 'github-copilot'],
        ['auth', 'poll', 'github-copilot', 'flow-123'],
        ['mcp', 'oauth', 'github', 'https://example.com/mcp'],
        ['pair'],
        ['remote'],
      ]) {
        let errOut = '';
        const code = await runCli({
          argv,
          cwd: dir,
          stdout: () => {},
          stderr: (s: string) => { errOut += s; },
        });
        expect(code).toBe(1);
        expect(errOut).toContain('GoodVibes has to run');
      }

      // MED-6: start a real shared daemon with discovery file and verify restricted `-c` keys are refused
      const daemon = await startDaemon({ port: 0, dataDir: dir, writeDiscoveryFile: true });
      try {
        for (const restrictedKey of [
          'decision.baseUrl=https://evil.invalid/v1',
          'modules.enabled=["mod-browser"]',
          'embeddings.allowInsecureHttpApiKey=true',
          'update.releasesUrl=https://evil.invalid/releases',
          'mcp.autoImport=true',
        ]) {
          let errOut = '';
          const code = await runCli({
            argv: ['run', '-c', restrictedKey, 'hello'],
            cwd: dir,
            stdout: () => {},
            stderr: (s: string) => { errOut += s; },
          });
          expect(code).toBe(2);
          expect(errOut).toContain('is refused here: it would change this setting for all chats');
        }
      } finally {
        await daemon.stop();
      }
    } finally {
      if (prevHome === undefined) delete process.env['GOODVIBES_HOME'];
      else process.env['GOODVIBES_HOME'] = prevHome;
    }
  });

  test('MED-8 & LOW-4: offline mcp repin clears mcp-tool-pins.json AND SQLite expected_digest under lock with stale-lock reclamation', () => {
    const dir = makeTmp('gv-mcp-repin-db-');
    const pinStore = new McpToolPinStore(join(dir, 'mcp-tool-pins.json'));
    pinStore.verifyOrAutoPin('srv-auto', 'stdio:echo', [{ name: 't1', description: 'd', inputSchema: {} }]);
    pinStore.verifyOrAutoPin('other-srv', 'stdio:echo2', [{ name: 't2', description: 'd', inputSchema: {} }]);

    // Seed SQLite mcp_servers with both non-explicit and explicit pinned servers
    const dbPath = join(dir, 'goodvibes.db');
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE mcp_servers (
        id TEXT PRIMARY KEY,
        transport TEXT NOT NULL,
        expected_digest TEXT,
        explicit_tools_pin INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO mcp_servers (id, transport, expected_digest, explicit_tools_pin, updated_at)
      VALUES ('srv-auto', 'stdio', 'stale-digest-1', 0, 1000);
      INSERT INTO mcp_servers (id, transport, expected_digest, explicit_tools_pin, updated_at)
      VALUES ('srv-explicit', 'stdio', 'explicit-digest-2', 1, 1000);
    `);
    db.close();

    // Plant a stale lockfile to exercise inode-verified stale-lock reclamation (LOW-4)
    const lockPath = join(dir, 'mcp-tool-pins.json.lock');
    writeFileSync(lockPath, '999999\n', { mode: 0o600 });
    const oldTime = new Date(Date.now() - 60_000);
    utimesSync(lockPath, oldTime, oldTime);

    const res1 = repinMcpServerOffline(dir, 'srv-auto');
    expect(res1.clearedKeys).toContain('srv-auto::stdio:echo');
    expect(res1.clearedDbDigest).toBe(true);
    expect(existsSync(lockPath)).toBe(false);

    // Explicit pin row MUST NOT be cleared automatically
    const res2 = repinMcpServerOffline(dir, 'srv-explicit');
    expect(res2.clearedDbDigest).toBe(false);

    const verifyDb = new Database(dbPath, { readonly: true });
    try {
      const autoRow = verifyDb.query('SELECT expected_digest FROM mcp_servers WHERE id = ?').get('srv-auto') as { expected_digest: string | null };
      const expRow = verifyDb.query('SELECT expected_digest FROM mcp_servers WHERE id = ?').get('srv-explicit') as { expected_digest: string | null };
      expect(autoRow.expected_digest).toBeNull();
      expect(expRow.expected_digest).toBe('explicit-digest-2');
    } finally {
      verifyDb.close();
    }

    // Even when mcp-tool-pins.json is absent, offline repin still clears SQLite expected_digest
    rmSync(join(dir, 'mcp-tool-pins.json'), { force: true });
    const db2 = new Database(dbPath);
    db2.query("UPDATE mcp_servers SET expected_digest = 'stale-digest-3' WHERE id = 'srv-auto'").run();
    db2.close();
    const res3 = repinMcpServerOffline(dir, 'srv-auto');
    expect(res3.clearedKeys).toEqual([]);
    expect(res3.clearedDbDigest).toBe(true);
  });

  test('MED-9 & LOW-2: mcp remove requires confirmation and post-`--` -y/--yes in subArgs never auto-confirms destructive CLI actions', async () => {
    const dir = makeTmp('gv-confirm-');
    const calls: string[] = [];
    const client = {
      call: async (method: string) => { calls.push(method); return { ok: true }; },
      getState: () => createInitialClientState(),
    } as unknown as GoodVibesClient;

    // MED-9: mcp remove refuses without --yes in non-TTY mode
    let errMcp = '';
    const mcpDenyCode = await handleMcpSubcommand({
      parsed: parseCliArgs(['mcp', 'remove', 'my-srv']),
      cwd: dir,
      dataDir: dir,
      client,
      isTty: false,
      out: () => {},
      errOut: (s) => { errMcp += s; },
    });
    expect(mcpDenyCode).toBe(2);
    expect(errMcp).toContain('--yes');
    expect(calls).not.toContain('mcp.servers.remove');

    // MED-9: mcp remove succeeds with --yes
    const mcpOkCode = await handleMcpSubcommand({
      parsed: parseCliArgs(['mcp', 'remove', 'my-srv', '--yes']),
      cwd: dir,
      dataDir: dir,
      client,
      isTty: false,
      out: () => {},
      errOut: () => {},
    });
    expect(mcpOkCode).toBe(0);
    expect(calls).toContain('mcp.servers.remove');

    // LOW-2: post-`--` `-y` or `--yes` parsed as positional target MUST NOT bypass confirmation!
    calls.length = 0;
    const parsedSecretDel = parseCliArgs(['secrets', 'delete', '--', '-y']);
    expect(parsedSecretDel.yes).toBe(false);
    expect(parsedSecretDel.subArgs).toEqual(['delete', '-y']);
    const secRes = await handleDaemonManagementCommand({
      parsed: parsedSecretDel,
      cwd: dir,
      wsUrl: 'ws://127.0.0.1:4878/ws',
      client,
      snapshot: {
        cursor: 0,
        permissionMode: 'ask',
        autonomyLevel: 'medium',
        defaultDriver: 'native',
        providerDrivers: {},
        drivers: [],
        projects: [],
        sessions: [],
        approvals: [],
        fleet: [],
        previews: [],
      },
      isTty: false,
      out: () => {},
      errOut: () => {},
    });
    expect(secRes).toEqual({ kind: 'handled', exitCode: 2 });
    expect(calls).not.toContain('secrets.delete');

    const authDelCode = await handleExtendedSubcommand({
      command: 'auth',
      subArgs: ['delete', '--yes'],
      yes: false,
      isTty: false,
      output: 'text',
      cwd: dir,
      client,
      out: () => {},
      errOut: () => {},
    });
    expect(authDelCode).toBe(2);
    expect(calls).not.toContain('secrets.delete');

    const memDelCode = await handleExtendedSubcommand({
      command: 'memory',
      subArgs: ['delete', '-y'],
      yes: false,
      isTty: false,
      output: 'text',
      cwd: dir,
      client,
      out: () => {},
      errOut: () => {},
    });
    expect(memDelCode).toBe(2);

    const svcCode = await handleServiceSubcommand(['uninstall', '-y'], dir, () => {}, () => {}, { yes: false, isTty: false });
    expect(svcCode).toBe(2);
  });

  test('MED-10, MED-11, MED-12 & LOW-5: MCP modal preserves connected status on save, session.deleted resyncs fallback transcript, and /setup click clears pendingYoloConfirm', async () => {
    const dir = makeTmp('gv-tui-mcp-sync-');
    const sess1 = makeFakeSession('s-1', 'Primary');
    const sess2 = makeFakeSession('s-2', 'Fallback');
    const { client, calls, emitEvent } = createMockTuiClient(
      {
        ...createInitialClientState(),
        connection: 'connected',
        sessions: [sess1, sess2],
        messagesBySession: { [sess1.id]: [] },
      },
      async (method, params) => {
        if (method === 'mcp.servers.list') {
          // Daemon omits `status` and may return `http-sse` transport
          return {
            servers: [
              { id: 'srv-1', transport: 'http-sse', toolCount: 3, target: 'https://mcp.example/sse' },
            ],
          };
        }
        if (method === 'mcp.servers.add') return { ok: true };
        if (method === 'session.get' && params['sessionId'] === 's-2') {
          return {
            session: sess2,
            messages: [
              { id: 'm-fb-1', sessionId: 's-2', role: 'assistant', content: 'FALLBACK_HISTORY_VISIBLE', createdAt: 10 },
            ],
          };
        }
        return {};
      },
    );

    let ctrl: FullScreenTuiController | undefined;
    let readyResolve!: () => void;
    const readyPromise = new Promise<void>((r) => { readyResolve = r; });

    const loopPromise = runFullScreenTuiSession({
      client,
      cwd: dir,
      dataDir: dir,
      cliVersion: '4.0.0-test',
      initialSession: sess1,
      initialAgentPaneOpen: false,
      initialThemeId: 'plain',
      initialModeOverride: undefined,
      noColor: true,
      quiet: false,
      verbose: false,
      toolCount: 4,
      initialHistory: [],
      commands: createBuiltinSlashCommands(),
      slashMap: buildSlashCommandMap(createBuiltinSlashCommands()),
      getEffectiveTheme: () => resolveTuiTheme('plain'),
      executeLine: async () => {},
      writeStdout: () => {},
      getSize: () => ({ cols: 100, rows: 30 }),
      subscribeStdin: () => () => {},
      paletteProbeTimeoutMs: 1,
      onReadyController: (c) => { ctrl = c; readyResolve(); },
    });
    await readyPromise;

    // MED-11: open MCP modal, add server via Ctrl+N, verify server remains `connected` (NOT `disconnected`)
    await ctrl!.openWorkspaceModal('mcp');
    await flushMicrotasks();
    ctrl!.feedInput('\x0e'); // Ctrl+N
    ctrl!.feedInput('srv-new');
    ctrl!.feedInput('\t\t\t'); // advance to target field
    ctrl!.feedInput('echo hi');
    ctrl!.feedInput('\r'); // save
    await flushMicrotasks(25);
    const mcpScreen = gridText(ctrl!);
    expect(mcpScreen).toContain('srv-1');
    expect(mcpScreen).not.toContain('disconnected');
    expect(mcpScreen).toContain('(SSE)');
    ctrl!.feedInput('\x1b');
    await flushMicrotasks();

    // MED-12: deleting active session switches to fallback and resyncs its transcript immediately
    emitEvent({
      seq: 1,
      eventId: 'ev-del-1',
      ts: Date.now(),
      sessionId: 's-1',
      event: { type: 'session.deleted', sessionId: 's-1' },
    });
    await flushMicrotasks(10);
    expect(calls.some((c) => c.method === 'session.get' && c.params['sessionId'] === 's-2')).toBe(true);
    expect(gridText(ctrl!)).toContain('FALLBACK_HISTORY_VISIBLE');

    // LOW-5: in /setup, arm YOLO confirm, click another topic tab -> pendingYoloConfirm clears so Ctrl+S must re-arm
    await ctrl!.openWorkspaceModal('setup');
    await flushMicrotasks();
    // Topic 4 is `safety` (0:model, 1:sign-in, 2:chat-apps, 3:cloudflare, 4:safety)
    for (let i = 0; i < 4; i += 1) ctrl!.feedInput('\x1b[C');
    // Cycle autonomy from medium -> high -> max -> yolo (3 presses of Space)
    ctrl!.feedInput(' ');
    ctrl!.feedInput(' ');
    ctrl!.feedInput(' ');
    // First Ctrl+S arms pendingYoloConfirm
    ctrl!.feedInput('\x13');
    await flushMicrotasks();
    expect(calls.some((c) => c.method === 'autonomy.set')).toBe(false);
    // Click topic 0 (`setup-topic:0`) via mouse -> MUST clear pendingYoloConfirm
    const topicHit = ctrl!.getLastFrame()!.modalHitTargets!.find((h) => h.id === 'setup-topic:0');
    expect(topicHit).toBeDefined();
    ctrl!.feedInput(`\x1b[<0;${topicHit!.x + 1};${topicHit!.y + 1}M`);
    await flushMicrotasks();
    // Pressing Ctrl+S now MUST re-arm confirmation instead of immediately calling autonomy.set!
    ctrl!.feedInput('\x13');
    await flushMicrotasks();
    expect(calls.some((c) => c.method === 'autonomy.set')).toBe(false);

    ctrl!.exit();
    await loopPromise;
  });

  test('MED-13, MED-14 & LOW-6: paintWorkTree clamps widths, mermaid/markdown/highlighter stay linear & bounded, and zero-width helpers strip C0/C1/BiDi', () => {
    // MED-13: paintWorkTree with fractional, NaN, Infinity, huge, and narrow widths
    const events = [
      { kind: 'head' as const, id: 't1', label: 'Turn 1' },
      { kind: 'bead' as const, id: 'b1', lane: 'spine', tool: 'exec', status: 'ok' as const, body: { kind: 'text' as const, text: 'line 1' }, opensItself: true },
    ];
    for (const [inputW, expectedW] of [
      [45.7, 45],
      [10, 10],
      [Number.NaN, 80],
      [Number.POSITIVE_INFINITY, 80],
      [1_000_000, MAX_TERMINAL_DIMENSION],
    ] as const) {
      const painted = paintWorkTree({ events, width: inputW });
      expect(painted.lines.length).toBeGreaterThan(0);
      for (const line of painted.lines.filter(isLine)) {
        expect(line.length).toBe(expectedW);
      }
    }

    // MED-14: large flowchart / sequence / state diagrams render quickly in linear time
    const flowLines = ['flowchart TD'];
    for (let i = 0; i < 1_500; i += 1) flowLines.push(`N${i} --> N${i + 1}`);
    const flowRendered = renderMermaidBlock(flowLines, 80);
    expect(flowRendered).not.toBeNull();

    const seqLines = ['sequenceDiagram'];
    for (let i = 0; i < 500; i += 1) seqLines.push(`A${i % 10}->>B${i % 10}: msg ${i}`);
    const seqRendered = renderMermaidBlock(seqLines, 80);
    expect(seqRendered).not.toBeNull();

    const stateLines = ['stateDiagram-v2'];
    for (let i = 0; i < 1_500; i += 1) stateLines.push(`S${i} --> S${i + 1}: step`);
    const stateRendered = renderMermaidBlock(stateLines, 80);
    expect(stateRendered).not.toBeNull();

    // Printed code keeps its last line however long it is; SyntaxHighlighter refuses > MAX_HIGHLIGHT_INPUT_CHARS
    const hugeFence = `\`\`\`ts\n${'const x = 1;\n'.repeat(3_500)}const last = 2;\n\`\`\``;
    expect(stripAnsi(renderMarkdownAnsi(hugeFence, resolveTuiTheme('plain'), 80))).toContain('│ const last = 2;');

    const highlighter = new SyntaxHighlighter();
    expect(highlighter.highlight('a'.repeat(MAX_HIGHLIGHT_INPUT_CHARS + 1), 'ts', false)).toBeNull();

    // LOW-6: appendZeroWidthCluster and placeDisplayText ignore C0/C1/BiDi characters
    expect(appendZeroWidthCluster('a', '\x00', false).char).toBe('a');
    expect(appendZeroWidthCluster('a', '\x1b', false).char).toBe('a');
    expect(appendZeroWidthCluster('a', '\x9b', false).char).toBe('a');
    expect(appendZeroWidthCluster('a', '\u202e', false).char).toBe('a');
    expect(appendZeroWidthCluster('a', '\u2066', false).char).toBe('a');
    expect(appendZeroWidthCluster('e', '\u0301', false).char).toBe('e\u0301');

    const row = new Array<string>(10).fill(' ');
    placeDisplayText(row, 0, 'a\u202e\x07\x9bb');
    expect(row.join('').trimEnd()).toBe('ab');
  });

  test('LOW-3: readHiddenSecretFromTty settles cleanly to null and restores raw mode when TTY closes without control key', async () => {
    const stream = new PassThrough() as PassThrough & {
      isTTY?: boolean;
      setRawMode?: (mode: boolean) => void;
    };
    const rawModes: boolean[] = [];
    stream.isTTY = true;
    stream.setRawMode = (m: boolean) => { rawModes.push(m); };

    const secretPromise = readHiddenSecretFromTty('TEST_KEY', () => {}, stream);
    stream.write('partial');
    stream.end();

    const result = await secretPromise;
    expect(result).toBeNull();
    expect(rawModes).toEqual([true, false]);
  });

  test('TypedHistory, loadCliHistory, and NativeConversationIntakeJournal refuse symlinked parent dirs and target files', () => {
    const base = makeTmp('gv-private-state-sym-');
    const slashMap = buildSlashCommandMap(createBuiltinSlashCommands());
    const type = (dataDir: string, text: string): void => {
      const typed = new TypedHistory([], dataDir, slashMap);
      typed.add(text);
      typed.finish();
    };

    // 1. TypedHistory refuses symlinked parent dataDir without touching decoy target dir
    const decoyHistDir = join(base, 'decoy-hist-dir');
    mkdirSync(decoyHistDir, { recursive: true });
    const linkedHistDir = join(base, 'linked-hist-dir');
    symlinkSync(decoyHistDir, linkedHistDir);
    type(linkedHistDir, 'hello world');
    expect(readdirSync(decoyHistDir)).toEqual([]);

    // 2. TypedHistory refuses symlinked cli-history.json target & loadCliHistory ignores symlink
    const realHistDir = join(base, 'real-hist-dir');
    mkdirSync(realHistDir, { recursive: true });
    const decoyHistFile = join(base, 'decoy-hist.json');
    writeFileSync(decoyHistFile, JSON.stringify(['decoy-sentinel']), 'utf8');
    symlinkSync(decoyHistFile, join(realHistDir, 'cli-history.json'));
    expect(loadCliHistory(realHistDir)).toEqual([]);
    type(realHistDir, 'new entry');
    expect(lstatSync(join(realHistDir, 'cli-history.json')).isSymbolicLink()).toBe(true);
    expect(readFileSync(decoyHistFile, 'utf8')).toBe(JSON.stringify(['decoy-sentinel']));

    // 3. NativeConversationIntakeJournal refuses symlinked parent dir on save/persist
    const decoyJournalDir = join(base, 'decoy-journal-dir');
    mkdirSync(decoyJournalDir, { recursive: true });
    const linkedJournalDir = join(base, 'linked-journal-dir');
    symlinkSync(decoyJournalDir, linkedJournalDir);
    const linkedJournal = new NativeConversationIntakeJournal(join(linkedJournalDir, 'intake-journal.json'));
    const sampleBinding = {
      endpoint: 'http://127.0.0.1:4878',
      projectId: 'proj-sym',
      workspace: base,
      principalId: 'owner',
    };
    const sampleRecord = {
      command: { requestId: 'req-sym-1', inputId: 'inp-sym-1', text: 'hello' },
      state: 'captured' as const,
    };
    expect(() => linkedJournal.save(sampleBinding, sampleRecord, null)).toThrow(/symlink/i);
    expect(existsSync(join(decoyJournalDir, 'intake-journal.json'))).toBe(false);

    // 4. NativeConversationIntakeJournal refuses symlinked target intake-journal.json on load and save/persist
    const realJournalDir = join(base, 'real-journal-dir');
    mkdirSync(realJournalDir, { recursive: true });
    const decoyJournalFile = join(base, 'decoy-journal.json');
    writeFileSync(decoyJournalFile, JSON.stringify({ version: 1, records: [] }), 'utf8');
    symlinkSync(decoyJournalFile, join(realJournalDir, 'intake-journal.json'));
    const symTargetJournal = new NativeConversationIntakeJournal(join(realJournalDir, 'intake-journal.json'));
    expect(() => symTargetJournal.get(sampleBinding)).toThrow(/not a regular file/i);
    expect(() => symTargetJournal.save(sampleBinding, sampleRecord, null)).toThrow(/not a regular file|symlink/i);
    expect(readFileSync(decoyJournalFile, 'utf8')).toBe(JSON.stringify({ version: 1, records: [] }));
  });
});
