import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import {
  applySessionEvent,
  createInitialClientState,
  GoodVibesClient,
  type ClientRuntimeState,
} from '@goodvibes/client-runtime';
import type { CheckpointRecord, OneUseSecretPromptRecord, SessionEvent } from '@goodvibes/contracts';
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
  getActiveTuiSecretPrompt,
  getSecretPromptRow,
  handleTuiSecretPromptInput,
  handleTuiSessionControlEvent,
  inspectMcpAppResourceFallback,
  parseMcpServerNameFromToolName,
} from './tui/secret-prompt-handler.ts';
import { handleTerminalEvent } from './tui/terminal-events.ts';
import { resolveTuiTheme } from './tui/themes.ts';
import { createInitialTuiState, type TuiSessionActions } from './tui/tui-state.ts';

interface RecordedRpc {
  readonly method: string;
  readonly params?: Record<string, unknown> | undefined;
}

class StubGoodVibesClient extends GoodVibesClient {
  readonly calls: RecordedRpc[] = [];
  reloadCount = 0;
  private stubState: ClientRuntimeState;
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

  apply(event: SessionEvent): void {
    this.stubState = applySessionEvent(this.stubState, event);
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

  test('handleTuiSecretPromptInput never echoes characters and calls secretPrompt.submit / secretPrompt.cancel', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'gv-cli-secret-input-'));
    try {
      const session = {
        id: 'sess_1',
        projectId: 'proj_a',
        title: 'Secret prompt session',
        driverId: 'native' as const,
        status: 'idle' as const,
        activeTurnId: null,
        createdAt: 1000,
        updatedAt: 1000,
      };
      const state: ClientRuntimeState = {
        ...createInitialClientState(),
        sessions: [session],
      };
      let refusal: string | undefined;
      const client = new StubGoodVibesClient(state, () => {
        if (refusal) throw new Error(refusal);
        return { ok: true };
      });
      const statusLines: string[] = [];
      const tui = createInitialTuiState({
        client,
        cwd: tempDir,
        dataDir: tempDir,
        cliVersion: '4.0.0-test',
        initialSession: session,
        initialAgentPaneOpen: false,
        initialThemeId: 'default',
        initialModeOverride: undefined,
        noColor: true,
        quiet: false,
        verbose: false,
        toolCount: 0,
        initialHistory: [],
        commands: [],
        slashMap: new Map(),
        getEffectiveTheme: (id) => resolveTuiTheme(id),
        executeLine: async () => {},
        writeStdout: () => {},
      });
      const actions: TuiSessionActions = {
        renderNow: () => {},
        setTransientStatus: (line) => { statusLines.push(line); },
        syncSpinner: () => {},
        stopSubscriptionPoll: () => {},
        cancelSubscriptionAuth: () => {},
        closeModal: () => {},
        openWorkspaceModal: async () => {},
        openShortcutsModal: () => {},
        openApprovalDetailModal: () => {},
        applyAutonomyLevel: async () => {},
        triggerModelWorkspaceRefresh: () => {},
        loadProvidersForModal: async () => [],
        startSubscriptionAuthFlow: () => {},
        openInBrowser: () => {},
        lendTerminal: () => () => {},
        refreshGitDirty: () => {},
        refreshAutonomyFallback: () => {},
        resyncActiveSession: () => {},
        setThemeId: () => {},
        setSessionId: () => {},
        executeSlashLine: async () => {},
        runWithSuspendedTty: (fn) => { fn(); },
        completeComposerToken: () => {},
        submitPromptText: () => {},
        submitComposer: () => {},
        openCommandPalette: async () => {},
        openHistorySearch: async () => {},
        openBlockActionsModal: async () => {},
        openExternalEditorNow: () => {},
        copyActiveSelection: () => false,
      };

      const prompt1: OneUseSecretPromptRecord = {
        id: 'sp_cli_1',
        sessionId: 'sess_1',
        label: 'Registry Passphrase',
        status: 'pending',
        expiresAt: 9_000_000,
        createdAt: 1000,
      };
      const happens = (event: SessionEvent): boolean => {
        client.apply(event);
        return handleTuiSessionControlEvent(tui, actions, event);
      };
      // A session that isn't the one in this window asks in its own window.
      expect(happens({ type: 'secret_prompt.requested', prompt: { ...prompt1, id: 'sp_elsewhere', sessionId: 'sess_2' } })).toBe(true);
      expect(getSecretPromptRow(tui)).toBeUndefined();
      expect(happens({ type: 'secret_prompt.requested', prompt: prompt1 })).toBe(true);
      expect(getActiveTuiSecretPrompt(tui)?.prompt.id).toBe('sp_cli_1');

      // Whoever is writing a message goes on writing it, and sends it as a message.
      const goToField = { kind: 'key', name: 's', ctrl: true } as const;
      for (const ch of 'hi') handleTerminalEvent(tui, actions, { kind: 'key', name: ch, char: ch });
      handleTerminalEvent(tui, actions, { kind: 'paste', text: ' there' });
      expect(tui.composer.getDisplayText()).toBe('hi there');
      expect(handleTuiSecretPromptInput(tui, actions, { kind: 'key', name: 'return' })).toBe(false);
      expect(getActiveTuiSecretPrompt(tui)?.enteredLength).toBe(0);
      expect(client.calls).toHaveLength(0);
      handleTerminalEvent(tui, actions, goToField);

      const typedSecret = 'my-ephemeral-pass-99';
      for (const ch of typedSecret) {
        expect(handleTuiSecretPromptInput(tui, actions, { kind: 'key', name: ch, char: ch })).toBe(true);
      }
      handleTuiSecretPromptInput(tui, actions, { kind: 'key', name: 'X', char: 'X' });
      handleTuiSecretPromptInput(tui, actions, { kind: 'key', name: 'backspace' });

      const row = getSecretPromptRow(tui);
      expect(row?.text).toBe('•'.repeat(typedSecret.length));
      const shown = JSON.stringify([row, statusLines]);
      expect(shown).not.toContain('my-ephemeral');
      expect(shown).not.toContain('pass-99');
      expect(tui.composer.getDisplayText()).toBe('hi there');

      handleTuiSecretPromptInput(tui, actions, { kind: 'key', name: 'enter' });
      await Promise.resolve();
      await Promise.resolve();
      expect(client.calls).toHaveLength(1);
      expect(client.calls[0]).toEqual({
        method: 'secretPrompt.submit',
        params: {
          promptId: 'sp_cli_1',
          value: typedSecret,
        },
      });
      expect(getActiveTuiSecretPrompt(tui)).toBeNull();

      const prompt2: OneUseSecretPromptRecord = {
        ...prompt1,
        id: 'sp_cli_2',
        label: 'Secondary Passphrase',
      };
      happens({ type: 'secret_prompt.requested', prompt: prompt2 });
      handleTerminalEvent(tui, actions, goToField);
      handleTuiSecretPromptInput(tui, actions, { kind: 'paste', text: 'do-not-submit' });
      expect(JSON.stringify([getSecretPromptRow(tui), statusLines])).not.toContain('do-not-submit');

      // The agent still waits when the service did not take the answer, so the request stays, with what was typed.
      refusal = 'the service is busy';
      for (const name of ['escape', 'enter']) {
        handleTuiSecretPromptInput(tui, actions, { kind: 'key', name });
        await Promise.resolve();
        await Promise.resolve();
        expect(getSecretPromptRow(tui)?.text).toContain(refusal);
        expect(getActiveTuiSecretPrompt(tui)).toMatchObject({ enteredLength: 'do-not-submit'.length, submitting: false });
      }
      refusal = undefined;
      client.calls.length = 1;

      handleTuiSecretPromptInput(tui, actions, { kind: 'key', name: 'escape' });
      await Promise.resolve();
      await Promise.resolve();
      expect(client.calls).toHaveLength(2);
      expect(client.calls[1]).toEqual({
        method: 'secretPrompt.cancel',
        params: {
          promptId: 'sp_cli_2',
        },
      });
      expect(getActiveTuiSecretPrompt(tui)).toBeNull();

      // The question ends while the secret is being typed: the rest of it must not land in the message.
      happens({ type: 'secret_prompt.requested', prompt: { ...prompt1, id: 'sp_cli_3' } });
      handleTerminalEvent(tui, actions, goToField);
      handleTerminalEvent(tui, actions, { kind: 'key', name: 'a', char: 'a' });
      happens({
        type: 'secret_prompt.resolved', promptId: 'sp_cli_3', sessionId: 'sess_1', status: 'expired', resolvedAt: 2000,
      });
      handleTerminalEvent(tui, actions, { kind: 'key', name: 'b', char: 'b' });
      handleTerminalEvent(tui, actions, { kind: 'key', name: 'return' });
      handleTerminalEvent(tui, actions, { kind: 'key', name: 'c', char: 'c' });
      expect(tui.composer.getDisplayText()).toBe('hi therec');
      expect(client.calls).toHaveLength(2);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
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

  test('handleTuiSessionControlEvent sanitizes ANSI/OSC/BiDi sequences in turn.resumed resumedBy and sibling control events', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'gv-cli-secret-prompt-'));
    try {
      const session = {
        id: 'sess_ctrl_1',
        projectId: 'proj_a',
        title: 'Control event sanitization',
        driverId: 'native' as const,
        status: 'idle' as const,
        activeTurnId: null,
        createdAt: 1000,
        updatedAt: 1000,
      };
      const state: ClientRuntimeState = {
        ...createInitialClientState(),
        sessions: [session],
      };
      const client = new StubGoodVibesClient(state, () => ({ ok: true }));
      const tui = createInitialTuiState({
        client,
        cwd: tempDir,
        dataDir: tempDir,
        cliVersion: '4.0.0-test',
        initialSession: session,
        initialAgentPaneOpen: false,
        initialThemeId: 'default',
        initialModeOverride: undefined,
        noColor: true,
        quiet: false,
        verbose: false,
        toolCount: 0,
        initialHistory: [],
        commands: [],
        slashMap: new Map(),
        getEffectiveTheme: (id) => resolveTuiTheme(id),
        executeLine: async () => {},
        writeStdout: () => {},
      });
      const actions: TuiSessionActions = {
        renderNow: () => {},
        setTransientStatus: () => {},
        syncSpinner: () => {},
        stopSubscriptionPoll: () => {},
        cancelSubscriptionAuth: () => {},
        closeModal: () => {},
        openWorkspaceModal: async () => {},
        openShortcutsModal: () => {},
        openApprovalDetailModal: () => {},
        applyAutonomyLevel: async () => {},
        triggerModelWorkspaceRefresh: () => {},
        loadProvidersForModal: async () => [],
        startSubscriptionAuthFlow: () => {},
        openInBrowser: () => {},
        lendTerminal: () => () => {},
        refreshGitDirty: () => {},
        refreshAutonomyFallback: () => {},
        resyncActiveSession: () => {},
        setThemeId: () => {},
        setSessionId: () => {},
        executeSlashLine: async () => {},
        runWithSuspendedTty: (fn) => { fn(); },
        completeComposerToken: () => {},
        submitPromptText: () => {},
        submitComposer: () => {},
        openCommandPalette: async () => {},
        openHistorySearch: async () => {},
        openBlockActionsModal: async () => {},
        openExternalEditorNow: () => {},
        copyActiveSelection: () => false,
      };

      // Untrusted remote wire payload with ANSI CSI, OSC 52, and BiDi override in `resumedBy`
      const maliciousResumedEvent: SessionEvent = JSON.parse(
        JSON.stringify({
          type: 'turn.resumed',
          sessionId: 'sess_ctrl_1',
          turnId: 'turn_1',
          suspensionId: 'susp_1',
          resumedBy: '\u001b]52;c;ZXZpbA==\u0007\u001b[31mmanual\u202e\u001b[0m',
        }),
      );
      expect(handleTuiSessionControlEvent(tui, actions, maliciousResumedEvent)).toBe(true);

      // Control-only resumedBy strips cleanly without empty parentheses or raw ESC bytes
      const controlOnlyResumedEvent: SessionEvent = JSON.parse(
        JSON.stringify({
          type: 'turn.resumed',
          sessionId: 'sess_ctrl_1',
          turnId: 'turn_1',
          suspensionId: 'susp_2',
          resumedBy: '\u001b]0;pwned\u0007\u001b[2J',
        }),
      );
      expect(handleTuiSessionControlEvent(tui, actions, controlOnlyResumedEvent)).toBe(true);

      const transcriptText = tui.transcriptLines.join('\n');
      expect(transcriptText).toContain('[Turn resumed (manual)]');
      expect(transcriptText).toContain('[Turn resumed]');
      expect(transcriptText).not.toContain('()');
      expect(transcriptText).not.toContain('\u001b');
      expect(transcriptText).not.toContain('\u0007');
      expect(transcriptText).not.toContain('\u202e');
      expect(transcriptText).not.toContain('ZXZpbA==');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
