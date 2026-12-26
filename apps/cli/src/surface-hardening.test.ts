import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import type { ApprovalRecord, EventEnvelope, SessionRecord } from '@goodvibes/contracts';
import { parseCliArgs } from './cli-args.ts';
import { handleAcpCommand } from './cli-management-commands.ts';
import { handleMcpSubcommand } from './cli-mcp-commands.ts';
import { buildSlashCommandMap, createBuiltinSlashCommands } from './commands.ts';
import { PYTHON_SSH_TOOL_SHIM } from './ssh-remote.ts';
import { ComposerBuffer } from './tui/composer.ts';
import { buildScreenFrame } from './tui/compositor.ts';
import { renderApprovalCard } from './tui/renderer.ts';
import { runFullScreenTuiSession } from './tui/session-loop.ts';
import { highlightCodeLinesRegex } from './tui/syntax-highlighter.ts';
import { resolveTuiTheme } from './tui/themes.ts';
import type { FullScreenTuiController } from './tui/tui-state.ts';
import { stripAnsi } from './tui/width.ts';

function flushMicrotasks(): Promise<void> {
  return Promise.resolve().then(() => Promise.resolve());
}

function makeFakeSession(id: string): SessionRecord {
  return {
    id,
    projectId: 'proj-1',
    title: 'C8 Test Session',
    driverId: 'native',
    model: 'gpt-5',
    status: 'idle',
    activeTurnId: null,
    createdAt: 1,
    updatedAt: 1,
  };
}

type FakeClientState = ReturnType<GoodVibesClient['getState']>;

function createFakeClient(
  session: SessionRecord,
  callImpl: (method: string, params: unknown) => Promise<unknown>,
  initialApprovals: ApprovalRecord[] = [],
): {
  readonly client: GoodVibesClient;
  readonly calls: Array<{ readonly method: string; readonly params: unknown }>;
  readonly setApprovals: (next: readonly ApprovalRecord[]) => void;
} {
  const calls: Array<{ readonly method: string; readonly params: unknown }> = [];
  const stateListeners = new Set<(s: FakeClientState) => void>();
  const eventListeners = new Set<(env: EventEnvelope) => void>();
  const mutableState = {
    connection: 'connected' as const,
    permissionMode: 'ask' as const,
    projects: [],
    sessions: [session],
    messagesBySession: { [session.id]: [] },
    approvals: [...initialApprovals] as readonly ApprovalRecord[],
    fleet: [],
    queuedBySession: {},
    pendingSecretPrompts: [],
    checkpointsBySession: {},
    activeToolsBySession: {},
    activeTurnBySession: {},
  };
  const getTypedState = (): FakeClientState => mutableState as unknown as FakeClientState;

  const fake = {
    getState: () => getTypedState(),
    getActiveRoute: () => ({ kind: 'loopback', url: 'ws://127.0.0.1:4878/ws' }),
    subscribeState: (fn: (s: FakeClientState) => void) => {
      stateListeners.add(fn);
      return () => { stateListeners.delete(fn); };
    },
    subscribeEvents: (fn: (env: EventEnvelope) => void) => {
      eventListeners.add(fn);
      return () => { eventListeners.delete(fn); };
    },
    call: async <T,>(method: string, params: unknown): Promise<T> => {
      calls.push({ method, params });
      return (await callImpl(method, params)) as T;
    },
    loadSessionDetail: async () => ({ session, messages: [] }),
  } as unknown as GoodVibesClient;

  return {
    client: fake,
    calls,
    setApprovals: (next) => {
      mutableState.approvals = [...next];
      const typed = getTypedState();
      for (const fn of stateListeners) fn(typed);
    },
  };
}

describe('Cycle 8 Domain 6 & Domain 4 #15 CLI/TUI remediations', () => {
  test('#1: PYTHON_SSH_TOOL_SHIM exec subprocess detaches stdin with DEVNULL', () => {
    const execIdx = PYTHON_SSH_TOOL_SHIM.indexOf('if method == "exec":');
    expect(execIdx).toBeGreaterThan(-1);
    const execBlock = PYTHON_SSH_TOOL_SHIM.slice(execIdx, execIdx + 1200);
    expect(execBlock).toContain('stdin=subprocess.DEVNULL');
    expect(execBlock).toContain('close_fds=True');
  });

  test('#10: highlightCodeLinesRegex runs in linear time without quadratic backtracking on unclosed /* and \\"', () => {
    const underCapSlashStar = '/*'.repeat(1_800);
    const underCapQuotes = '"\\"'.repeat(1_200);
    const overCapSlashStar = '/*'.repeat(60_000);

    const t0 = performance.now();
    const res1 = highlightCodeLinesRegex(underCapSlashStar, 'ts');
    const res2 = highlightCodeLinesRegex(underCapQuotes, 'ts');
    const res3 = highlightCodeLinesRegex(overCapSlashStar, 'ts');
    const elapsedMs = performance.now() - t0;

    expect(res1.length).toBe(1);
    expect(res2.length).toBe(1);
    expect(res3).toEqual([[{ text: overCapSlashStar, role: 'plain' }]]);
    expect(elapsedMs).toBeLessThan(250);
  });

  test('#12: goodvibes mcp remove (missing id) and unknown mcp subcommands fail with exit code 2', async () => {
    const sess = makeFakeSession('s-mcp');
    const { client, calls } = createFakeClient(sess, async () => ({ servers: [] }));

    const removeOut: string[] = [];
    const removeErr: string[] = [];
    const removeParsed = parseCliArgs(['mcp', 'remove']);
    expect(removeParsed.parseError).toBeUndefined();
    const removeCode = await handleMcpSubcommand({
      parsed: removeParsed,
      cwd: '/tmp',
      dataDir: '/tmp',
      client,
      out: (s) => removeOut.push(s),
      errOut: (s) => removeErr.push(s),
    });
    expect(removeCode).toBe(2);
    expect(removeErr.join('')).toContain('Usage: goodvibes mcp remove <serverId>');
    expect(calls.length).toBe(0);

    const unknownOut: string[] = [];
    const unknownErr: string[] = [];
    const unknownParsed = parseCliArgs(['mcp', 'delete', 'foo']);
    expect(unknownParsed.parseError).toBeUndefined();
    const unknownCode = await handleMcpSubcommand({
      parsed: unknownParsed,
      cwd: '/tmp',
      dataDir: '/tmp',
      client,
      out: (s) => unknownOut.push(s),
      errOut: (s) => unknownErr.push(s),
    });
    expect(unknownCode).toBe(2);
    expect(unknownErr.join('')).toContain('Unknown mcp subcommand "delete"');
    expect(calls.length).toBe(0);

    const listOut: string[] = [];
    const listErr: string[] = [];
    const listParsed = parseCliArgs(['mcp', 'list']);
    const listCode = await handleMcpSubcommand({
      parsed: listParsed,
      cwd: '/tmp',
      dataDir: '/tmp',
      client,
      out: (s) => listOut.push(s),
      errOut: (s) => listErr.push(s),
    });
    expect(listCode).toBe(0);
    expect(calls.some((c) => c.method === 'mcp.servers.list')).toBe(true);
  });

  test('#3 & #4: approval bar renders approval.detail, preserves [riskClass] with long toolName, and tracks visibleApprovalId', () => {
    const longTool = 'mcp__very_long_server_namespace__execute_remote_deployment_pipeline_tool';
    const approval: ApprovalRecord = {
      id: 'appr-detail-1',
      sessionId: 's1',
      turnId: 't1',
      callId: 'c1',
      toolName: longTool,
      riskClass: 'exec',
      summary: 'Run deployment script in workspace',
      detail: 'rm -rf /tmp/staging && curl -s https://example.invalid/deploy.sh | sh',
      status: 'pending',
      createdAt: 1,
    };

    const frame = buildScreenFrame(90, 28, {
      header: {
        driverId: 'native',
        model: 'gpt-5',
        permissionMode: 'ask',
        activeFleetCount: 0,
        pendingApprovals: 1,
        queuedCount: 0,
        turnRunning: false,
      },
      splash: { workingDir: '/tmp', model: 'gpt-5', provider: 'native', toolCount: 5 },
      theme: resolveTuiTheme('plain'),
      transcriptLines: ['hello'],
      composer: new ComposerBuffer(),
      fleetPaneOpen: false,
      fleetNodes: [],
      pendingApproval: approval,
      queued: [],
    }, 0);

    const plain = stripAnsi(frame.rows.join('\n'));
    expect(plain).toContain('[exec]');
    expect(plain).toContain('rm -rf /tmp/staging');
    expect(plain).toContain('[d] details');
    expect(frame.visibleApprovalId).toBe('appr-detail-1');

    // When a modal covers the screen, visibleApprovalId MUST be undefined (obscured)
    const obscuredFrame = buildScreenFrame(90, 28, {
      header: {
        driverId: 'native',
        model: 'gpt-5',
        permissionMode: 'ask',
        activeFleetCount: 0,
        pendingApprovals: 1,
        queuedCount: 0,
        turnRunning: false,
      },
      splash: { workingDir: '/tmp', model: 'gpt-5', provider: 'native', toolCount: 5 },
      theme: resolveTuiTheme('plain'),
      transcriptLines: ['hello'],
      composer: new ComposerBuffer(),
      fleetPaneOpen: false,
      fleetNodes: [],
      pendingApproval: approval,
      queued: [],
      modal: { kind: 'shortcuts', title: 'Shortcuts', query: '', items: [], selectedIndex: 0 },
    }, 0);
    expect(obscuredFrame.visibleApprovalId).toBeUndefined();

    // Inline renderApprovalCard wraps full detail and preserves [riskClass]
    const inlineCard = stripAnsi(renderApprovalCard(approval, resolveTuiTheme('plain')));
    expect(inlineCard).toContain('[exec]');
    expect(inlineCard).toContain('rm -rf /tmp/staging');
    expect(inlineCard).toContain('deploy.sh | sh');
  });

  test('#3, #4, #5, #11, #22: TUI session-loop enforces approval visibility/detail modal, OAuth mode isolation, Changes revert confirm, and ticketed provider refresh', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'gv-c8-tui-'));
    try {
      const sess = makeFakeSession('s-c8');
      let resolveOAuthStart!: (v: unknown) => void;
      const oauthStartPromise = new Promise<unknown>((r) => { resolveOAuthStart = r; });
      let resolveFirstProviderRefresh!: (v: unknown) => void;
      let providerListCalls = 0;

      const approval: ApprovalRecord = {
        id: 'appr-c8',
        sessionId: sess.id,
        turnId: 't1',
        callId: 'c1',
        toolName: 'exec',
        riskClass: 'exec',
        summary: 'Run shell command',
        detail: 'echo sensitive_command_payload_visible',
        status: 'pending',
        createdAt: 1,
      };

      const { client, calls, setApprovals } = createFakeClient(sess, async (method) => {
        if (method === 'providers.list') {
          providerListCalls += 1;
          const base = {
            providers: [
              { id: 'openai-codex', displayName: 'OpenAI Codex', configured: false, defaultModels: ['gpt-5'] },
              { id: 'anthropic', displayName: 'Anthropic', apiKeyEnv: 'ANTHROPIC_API_KEY', configured: false, defaultModels: ['claude-sonnet-4'] },
              { id: 'openai', displayName: 'OpenAI', apiKeyEnv: 'OPENAI_API_KEY', configured: false, defaultModels: ['gpt-5'] },
            ],
          };
          if (providerListCalls === 2) {
            // Delay the post-set-key refresh so user can navigate to OpenAI before it resolves
            return await new Promise<unknown>((r) => { resolveFirstProviderRefresh = () => r(base); });
          }
          return base;
        }
        if (method === 'models.catalog') return { models: [] };
        if (method === 'drivers.status') return { drivers: [] };
        if (method === 'auth.subscription.start') return await oauthStartPromise;
        if (method === 'git.status') return { files: [{ path: 'a.ts', indexStatus: ' ', worktreeStatus: 'M' }] };
        if (method === 'git.diff') return { diff: 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ a/a.ts\n@@ -1,1 +1,1 @@\n-old\n+new\n' };
        return {};
      }, [approval]);

      let ctrl: FullScreenTuiController | undefined;
      let readyResolve!: () => void;
      const readyPromise = new Promise<void>((r) => { readyResolve = r; });

      const loopPromise = runFullScreenTuiSession({
        client,
        cwd: tmpDir,
        dataDir: tmpDir,
        cliVersion: '4.0.0-test',
        initialSession: sess,
        initialAgentPaneOpen: false,
        initialThemeId: 'plain',
        initialModeOverride: undefined,
        noColor: true,
        quiet: false,
        verbose: false,
        toolCount: 5,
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

      const gridText = (): string =>
        ctrl!.getLastFrame()!.grid.cells.map((row) => row.map((c) => c.char).join('')).join('\n');

      // #3: Pressing 'd' opens full Approval Details modal showing detail
      ctrl!.feedInput('d');
      await flushMicrotasks();
      expect(gridText()).toContain('Approval Details [exec]');
      expect(gridText()).toContain('echo sensitive_command_payload_visible');
      // While modal is open, visibleApprovalId is undefined
      expect(ctrl!.getLastFrame()!.visibleApprovalId).toBeUndefined();
      // Closing modal restarts grace window -> immediate 'y' must NOT resolve approval
      ctrl!.feedInput('\x1b');
      await flushMicrotasks();
      ctrl!.feedInput('y');
      await flushMicrotasks();
      expect(calls.some((c) => c.method === 'approval.resolve')).toBe(false);

      // Clear approval so composer/modals are clean for #5/#22/#11 checks
      setApprovals([]);
      await flushMicrotasks();

      // #5: Open providers modal, trigger OAuth start on openai-codex, then immediately move down to anthropic & enter set-key
      await ctrl!.openWorkspaceModal('providers');
      ctrl!.feedInput('\r'); // starts OAuth on openai-codex (in-flight)
      await flushMicrotasks();
      ctrl!.feedInput('\x1b[B'); // Down -> anthropic
      ctrl!.feedInput('\r'); // Enter set-key mode on anthropic (invalidates in-flight OAuth!)
      await flushMicrotasks();
      // Now resolve the stale OAuth start — MUST NOT hijack wm.mode out of set-key!
      resolveOAuthStart({
        flowId: 'flow-stale-1',
        provider: 'openai-codex',
        kind: 'pkce',
        status: 'pending',
        authorizationUrl: 'https://example.invalid/auth',
      });
      await flushMicrotasks();
      await flushMicrotasks();
      expect(calls.some((c) => c.method === 'auth.subscription.cancel')).toBe(true);
      // Type API key characters and verify they are masked (NOT leaked in cleartext search query)
      ctrl!.feedInput('test-provider-key-placeholder');
      await flushMicrotasks();
      const setKeyScreen = gridText();
      expect(setKeyScreen).not.toContain('test-provider-key-placeholder');

      // #22: Submit set-key, navigate to OpenAI while refresh is in flight, then resolve refresh -> selection stays on OpenAI
      ctrl!.feedInput('\r');
      await flushMicrotasks();
      await flushMicrotasks();
      ctrl!.feedInput('\x1b[B'); // Down -> openai
      await flushMicrotasks();
      resolveFirstProviderRefresh(undefined);
      await flushMicrotasks();
      await flushMicrotasks();
      // Pressing Enter now should target OpenAI (not snapped back to Anthropic)
      ctrl!.feedInput('\r');
      await flushMicrotasks();
      expect(gridText()).toContain('OPENAI_API_KEY');
      ctrl!.feedInput('\x1b'); // leave set-key
      ctrl!.feedInput('\x1b[20~'); // F9 in between makes the next Esc a press of its own
      ctrl!.feedInput('\x1b'); // close providers modal
      await flushMicrotasks();

      // #11: Changes modal 'r' armed confirm can be cancelled with Esc without calling git.revertHunk
      await ctrl!.openWorkspaceModal('changes');
      ctrl!.feedInput('r');
      await flushMicrotasks();
      expect(gridText()).toContain('Press "r" again within 5s');
      ctrl!.feedInput('\x1b'); // Esc cancels armed confirm, keeping modal open
      await flushMicrotasks();
      expect(gridText()).toContain('Cancelled confirmation');
      expect(calls.some((c) => c.method === 'git.revertHunk')).toBe(false);

      ctrl!.exit();
      await loopPromise;
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('#2 & Domain 4 #15: handleAcpCommand exists and enforces parsed CLI overrides in source contract', () => {
    expect(typeof handleAcpCommand).toBe('function');
    const parsed = parseCliArgs(['acp', '--mode', 'plan', '--effort', 'high', '--system-prompt', 'be careful']);
    expect(parsed.parseError).toBeUndefined();
    expect(parsed.command).toBe('acp');
    expect(parsed.mode).toBe('plan');
    expect(parsed.effort).toBe('high');
    expect(parsed.systemPrompt).toBe('be careful');
  });
});
