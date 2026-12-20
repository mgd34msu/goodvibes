import { describe, expect, test } from 'bun:test';
import {
  createInitialClientState,
  GoodVibesClient,
  type ClientRuntimeState,
} from '@goodvibes/client-runtime';
import type { CheckpointRecord, OneUseSecretPromptRecord } from '@goodvibes/contracts';
import {
  createBuiltinSlashCommands,
  type SlashCommandContext,
} from './commands.ts';
import {
  formatMultiRepoCheckpointList,
  formatUndoSummary,
} from './tree-and-checkpoints.ts';
import { isStreamingOnlyStateDelta } from './tui/frame-scheduler.ts';
import {
  extractMcpAppUiUri,
  formatMcpAppTextFallback,
  inspectMcpAppResourceFallback,
  MaskedSecretPromptController,
  parseMcpServerNameFromToolName,
} from './tui/secret-prompt-handler.ts';

interface RecordedRpc {
  readonly method: string;
  readonly params?: Record<string, unknown> | undefined;
}

class StubGoodVibesClient extends GoodVibesClient {
  readonly calls: RecordedRpc[] = [];
  reloadCount = 0;
  private readonly stubState: ClientRuntimeState;
  private readonly stubHandler: (method: string, params?: Record<string, unknown>) => unknown;

  constructor(
    state: ClientRuntimeState,
    handler: (method: string, params?: Record<string, unknown>) => unknown,
  ) {
    super({ wsUrl: 'ws://127.0.0.1:4878/ws' });
    this.stubState = state;
    this.stubHandler = handler;
  }

  override getState(): ClientRuntimeState {
    return this.stubState;
  }

  override async call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
    this.calls.push({ method, params });
    return this.stubHandler(method, params) as T;
  }

  override async loadSessionDetail() {
    this.reloadCount += 1;
    return {
      cursor: this.stubState.cursor,
      session: this.stubState.sessions[0]!,
      messages: [],
      queued: [],
      checkpoints: [],
    };
  }
}

function makeCommandContext(client: GoodVibesClient, sessionId: string, output: string[]): SlashCommandContext {
  let cpSeq = 0;
  return {
    client,
    sessionId,
    projectId: 'proj_a',
    cwd: '/work/repo-a',
    write: (text) => {
      output.push(text);
    },
    setSessionId: () => {},
    toggleAgentPane: () => false,
    setTheme: () => true,
    exit: () => {},
    nextCheckpointNum: () => ++cpSeq,
  };
}

describe('CLI /tree, multi-repo checkpoints, masked secret prompt & MCP App fallback', () => {
  test('/tree command is declaratively registered and calls session.tree, session.branch.switch, and session.branch.summarize', async () => {
    const builtins = createBuiltinSlashCommands();
    const treeCmd = builtins.find((c) => c.name === 'tree');
    expect(treeCmd).toBeDefined();
    expect(treeCmd?.usage.startsWith('/tree')).toBe(true);

    const state: ClientRuntimeState = {
      ...createInitialClientState(),
      sessions: [
        {
          id: 'sess_tree_1',
          projectId: 'proj_a',
          title: 'Tree session',
          driverId: 'native',
          activeLeafId: 'msg_2',
          status: 'idle',
          activeTurnId: null,
          createdAt: 1000,
          updatedAt: 1000,
        },
      ],
    };

    const client = new StubGoodVibesClient(state, (method) => {
      if (method === 'session.tree') {
        return {
          ok: true,
          sessionId: 'sess_tree_1',
          activeLeafId: 'msg_2',
          nodes: [
            {
              message: { id: 'msg_1', role: 'user', content: 'Initial request', createdAt: 1000 },
              branchId: 'main',
              childrenIds: ['msg_2', 'msg_3'],
              depth: 0,
            },
            {
              message: { id: 'msg_2', role: 'assistant', content: 'First answer', createdAt: 1001 },
              parentId: 'msg_1',
              branchId: 'main',
              childrenIds: [],
              depth: 1,
            },
            {
              message: { id: 'msg_3', role: 'assistant', content: 'Alternate branch', createdAt: 1002 },
              parentId: 'msg_1',
              branchId: 'alt',
              childrenIds: [],
              depth: 1,
            },
          ],
          summaries: [],
        };
      }
      if (method === 'session.branch.switch') {
        return { ok: true, activeLeafId: 'msg_3', branchId: 'alt' };
      }
      if (method === 'session.branch.summarize') {
        return {
          ok: true,
          summary: {
            id: 'bsum_1',
            sessionId: 'sess_tree_1',
            branchId: 'alt',
            leafMessageId: 'msg_3',
            summary: 'Explored alternative implementation.',
            createdAt: 1003,
          },
        };
      }
      return {};
    });

    const out: string[] = [];
    const ctx = makeCommandContext(client, 'sess_tree_1', out);

    await treeCmd!.run([], ctx);
    expect(client.calls[0]).toEqual({ method: 'session.tree', params: { sessionId: 'sess_tree_1' } });
    expect(out.join('')).toContain('* msg_2 [assistant] (main)');
    expect(out.join('')).toContain('- msg_3 [assistant] (alt)');
    expect(out.join('')).not.toContain('undefined');

    out.length = 0;
    await treeCmd!.run(['switch', 'msg_3'], ctx);
    expect(client.calls[1]).toEqual({
      method: 'session.branch.switch',
      params: { sessionId: 'sess_tree_1', targetLeafId: 'msg_3' },
    });
    expect(client.reloadCount).toBe(1);
    expect(out.join('')).toContain('Switched session branch to leaf msg_3 (branch alt)');

    out.length = 0;
    await treeCmd!.run(['summarize', 'alt'], ctx);
    expect(client.calls[2]).toEqual({
      method: 'session.branch.summarize',
      params: { sessionId: 'sess_tree_1', branchId: 'alt' },
    });
    expect(out.join('')).toContain('Branch summary (alt):');
    expect(out.join('')).toContain('Explored alternative implementation.');
    expect(out.join('')).not.toContain('[object Object]');
  });

  test('/checkpoint, /rollback, and /undo display multi-repo checkpoint groups (groupId / repoPath)', async () => {
    const cpA: CheckpointRecord = {
      id: 'cp_a',
      sessionId: 'sess_mr_1',
      groupId: 'grp_multi_99',
      repoPath: '/work/repo-a',
      projectId: 'proj_a',
      refName: 'refs/goodvibes/checkpoints/sess_mr_1/cp_a',
      commitSha: '11111111aaaaaaaabbbbbbbbccccccccdddddddd',
      label: 'Turn 1 repo A',
      createdAt: 1000,
    };
    const cpB: CheckpointRecord = {
      id: 'cp_b',
      sessionId: 'sess_mr_1',
      groupId: 'grp_multi_99',
      repoPath: '/work/repo-b',
      projectId: 'proj_b',
      refName: 'refs/goodvibes/checkpoints/sess_mr_1/cp_b',
      commitSha: '22222222aaaaaaaabbbbbbbbccccccccdddddddd',
      label: 'Turn 1 repo B',
      createdAt: 1001,
    };

    const groupedList = formatMultiRepoCheckpointList([cpA, cpB]);
    expect(groupedList).toContain('Group grp_multi_99 (2 repo checkpoints):');
    expect(groupedList).toContain('repo:/work/repo-a');
    expect(groupedList).toContain('repo:/work/repo-b');

    const undoText = formatUndoSummary({
      removedMessages: 2,
      workspaceRestored: true,
      restoredGroupId: 'grp_multi_99',
      restoredRepos: ['/work/repo-a', '/work/repo-b'],
    }, false);
    expect(undoText).toContain('[group:grp_multi_99]');
    expect(undoText).toContain('across 2 repo(s): /work/repo-a, /work/repo-b');

    const state: ClientRuntimeState = {
      ...createInitialClientState(),
      sessions: [
        {
          id: 'sess_mr_1',
          projectId: 'proj_a',
          title: 'Multi-repo',
          driverId: 'native',
          status: 'idle',
          activeTurnId: null,
          createdAt: 1000,
          updatedAt: 1000,
        },
      ],
      checkpointsBySession: { sess_mr_1: [cpA, cpB] },
    };
    const client = new StubGoodVibesClient(state, () => ({ ok: true }));
    const builtins = createBuiltinSlashCommands();
    const checkpointCmd = builtins.find((c) => c.name === 'checkpoint')!;
    const rollbackCmd = builtins.find((c) => c.name === 'rollback')!;
    const out: string[] = [];
    const ctx = makeCommandContext(client, 'sess_mr_1', out);

    await checkpointCmd.run(['list'], ctx);
    expect(out.join('')).toContain('Group grp_multi_99');

    out.length = 0;
    await rollbackCmd.run(['cp_b'], ctx);
    expect(client.calls[0]).toEqual({
      method: 'git.checkpoint.restore',
      params: { cwd: '/work/repo-b', checkpoint: cpB },
    });
    expect(out.join('')).toContain('group:grp_multi_99');
    expect(out.join('')).toContain('repo:/work/repo-b');
  });

  test('MaskedSecretPromptController never echoes characters and calls secretPrompt.submit / secretPrompt.cancel', async () => {
    const rpcCalls: RecordedRpc[] = [];
    const statusLines: string[] = [];
    const controller = new MaskedSecretPromptController(
      {
        call: async <T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> => {
          rpcCalls.push({ method, params });
          return { ok: true } as T;
        },
      },
      (line) => {
        statusLines.push(line);
      },
    );

    const prompt1: OneUseSecretPromptRecord = {
      id: 'sp_cli_1',
      sessionId: 'sess_1',
      label: 'Registry Passphrase',
      allowedToolName: 'deploy_cli',
      status: 'pending',
      expiresAt: 9_000_000,
      createdAt: 1000,
    };
    controller.enqueue(prompt1);
    expect(controller.hasActivePrompt()).toBe(true);

    const typedSecret = 'my-ephemeral-pass-99';
    for (const ch of typedSecret) {
      expect(await controller.handleTerminalInput({ kind: 'key', name: ch, char: ch })).toBe(true);
    }
    // Add one extra char then backspace it
    await controller.handleTerminalInput({ kind: 'key', name: 'X', char: 'X' });
    await controller.handleTerminalInput({ kind: 'key', name: 'backspace' });

    // Confirm NONE of the emitted status lines ever echo the secret or substrings of it
    const combinedStatus = statusLines.join('\n');
    expect(combinedStatus).not.toContain('my-ephemeral');
    expect(combinedStatus).not.toContain('pass-99');
    expect(combinedStatus).toContain('•'.repeat(typedSecret.length));

    // Submit on Enter
    await controller.handleTerminalInput({ kind: 'key', name: 'enter' });
    expect(rpcCalls).toHaveLength(1);
    expect(rpcCalls[0]).toEqual({
      method: 'secretPrompt.submit',
      params: {
        promptId: 'sp_cli_1',
        value: typedSecret,
      },
    });
    expect(controller.hasActivePrompt()).toBe(false);

    // Enqueue second prompt, paste text, then cancel with Escape
    const prompt2: OneUseSecretPromptRecord = {
      ...prompt1,
      id: 'sp_cli_2',
      label: 'Secondary Passphrase',
    };
    controller.enqueue(prompt2);
    await controller.handleTerminalInput({ kind: 'paste', text: 'do-not-submit' });
    expect(statusLines.join('\n')).not.toContain('do-not-submit');

    await controller.handleTerminalInput({ kind: 'key', name: 'escape' });
    expect(rpcCalls).toHaveLength(2);
    expect(rpcCalls[1]).toEqual({
      method: 'secretPrompt.cancel',
      params: {
        promptId: 'sp_cli_2',
      },
    });
    expect(controller.hasActivePrompt()).toBe(false);
  });

  test('MCP Apps CLI/TUI text fallback extracts ui:// URI, strips scripts/HTML, and calls mcp.apps.readResource', async () => {
    expect(extractMcpAppUiUri('See ui://dashboard/overview for charts')).toBe('ui://dashboard/overview');
    expect(extractMcpAppUiUri('ui://bad/../path')).toBeUndefined();

    const fallback = formatMcpAppTextFallback({
      serverId: 'analytics',
      resourceUri: 'ui://dashboard/overview',
      previewText: '<h1>Overview</h1><script>alert(1)</script><p>Latency 12ms</p>',
    });
    expect(fallback).toContain('[MCP App UI Fallback] server=analytics uri=ui://dashboard/overview');
    expect(fallback).toContain('Overview Latency 12ms');
    expect(fallback).not.toContain('<script>');
    expect(fallback).not.toContain('alert(1)');

    const calls: RecordedRpc[] = [];
    const rendered = await inspectMcpAppResourceFallback(
      {
        call: async <T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> => {
          calls.push({ method, params });
          return {
            uri: 'ui://dashboard/overview',
            contents: [{ mimeType: 'text/html', text: '<div>Healthy <b>99.9%</b></div>' }],
          } as T;
        },
      },
      { serverId: 'analytics', resourceUri: 'ui://dashboard/overview', sessionId: 'sess_1' },
    );
    expect(calls[0]).toEqual({
      method: 'mcp.apps.readResource',
      params: { serverName: 'analytics', uri: 'ui://dashboard/overview', sessionId: 'sess_1' },
    });
    expect(rendered).toContain('Healthy 99.9%');
  });

  test('parseMcpServerNameFromToolName handles colon, single-underscore, and double-underscore formats; frame scheduler catches secret/suspension deltas', () => {
    expect(parseMcpServerNameFromToolName('mcp:github:get_issue')).toBe('github');
    expect(parseMcpServerNameFromToolName('mcp_github_get_issue')).toBe('github');
    expect(parseMcpServerNameFromToolName('mcp__github__get_issue')).toBe('github');

    const base = createInitialClientState();
    const withPrompt: ClientRuntimeState = {
      ...base,
      pendingSecretPrompts: [{
        id: 'sp_delta_1',
        sessionId: 'sess_1',
        label: 'Token',
        status: 'pending',
        expiresAt: 9_000_000,
        createdAt: 1000,
      }],
    };
    const withSuspended: ClientRuntimeState = {
      ...base,
      suspendedBySession: {
        sess_1: { suspensionId: 'susp_1', reason: 'wait', suspendedAt: 1000 },
      },
    };
    const withSignal: ClientRuntimeState = {
      ...base,
      lastSignalBySession: {
        sess_1: { signalId: 'sig_1', signalName: 'go', at: 1000 },
      },
    };
    expect(isStreamingOnlyStateDelta(base, withPrompt, 'sess_1')).toBe(false);
    expect(isStreamingOnlyStateDelta(base, withSuspended, 'sess_1')).toBe(false);
    expect(isStreamingOnlyStateDelta(base, withSignal, 'sess_1')).toBe(false);
  });
});
