import { describe, expect, test } from 'bun:test';
import { createInitialClientState, GoodVibesClient, type ClientRuntimeState } from '@goodvibes/client-runtime';
import { createBuiltinSlashCommands, type SlashCommandContext } from './commands.ts';

class StubGoodVibesClient extends GoodVibesClient {
  private readonly stubState: ClientRuntimeState;
  private readonly stubHandler: (method: string, params: Record<string, unknown>) => Promise<unknown>;

  constructor(handler: (method: string, params: Record<string, unknown>) => Promise<unknown>) {
    super({ wsUrl: 'ws://127.0.0.1:4878/ws' });
    this.stubHandler = handler;
    this.stubState = {
      ...createInitialClientState(),
      messagesBySession: {
        sess_1: [
          { id: 'm1', sessionId: 'sess_1', role: 'user', content: 'first', deliveryState: 'sent', createdAt: 1, updatedAt: 1 },
          { id: 'm2', sessionId: 'sess_1', role: 'assistant', content: 'reply 1', deliveryState: 'sent', createdAt: 2, updatedAt: 2 },
          { id: 'm3', sessionId: 'sess_1', role: 'user', content: 'second', deliveryState: 'sent', createdAt: 3, updatedAt: 3 },
          { id: 'm4', sessionId: 'sess_1', role: 'assistant', content: 'reply 2', deliveryState: 'sent', createdAt: 4, updatedAt: 4 },
        ],
      },
    };
  }

  override getState(): ClientRuntimeState {
    return this.stubState;
  }

  override async loadSessionDetail(sessionId: string) {
    return {
      session: {
        id: sessionId,
        projectId: 'proj_1',
        title: 'Test',
        driverId: 'native' as const,
        status: 'idle' as const,
        activeTurnId: null,
        createdAt: 1,
        updatedAt: 1,
      },
      messages: [...(this.stubState.messagesBySession[sessionId] ?? [])],
      queued: [],
      checkpoints: [],
      cursor: 0,
    };
  }

  override async call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
    return (await this.stubHandler(method, params ?? {})) as T;
  }
}

function makeFakeClient(handler: (method: string, params: Record<string, unknown>) => Promise<unknown>): GoodVibesClient {
  return new StubGoodVibesClient(handler);
}

function makeCtx(client: GoodVibesClient, output: string[]): SlashCommandContext {
  let currentSession = 'sess_1';
  return {
    client,
    get sessionId() { return currentSession; },
    projectId: 'proj_1',
    cwd: '/tmp/non-git-dir',
    nextCheckpointNum: () => 1,
    write: (text) => { output.push(text); },
    toggleAgentPane: () => false,
    setSessionId: (id) => { currentSession = id; },
    setTheme: () => {},
    exit: () => {},
  };
}

describe('CLI slash commands audit fixes (/delete, /undo, /hooks)', () => {
  test('/delete surfaces preserved-worktree warnings and only sends forceDeleteWorktree with --force-worktree', async () => {
    const calls: Array<{ readonly method: string; readonly params: Record<string, unknown> }> = [];
    const client = makeFakeClient(async (method, params) => {
      calls.push({ method, params });
      if (method === 'session.delete') {
        if (params['forceDeleteWorktree'] === true) {
          return { ok: true, deleted: true };
        }
        return {
          ok: true,
          deleted: true,
          worktreePreserved: true,
          worktreePath: '/tmp/wts/subagent-1',
          branchName: 'gv/subagent-1',
          dirtyFilesCount: 0,
          unmergedCommitsCount: 2,
          warning: 'Preserved managed worktree "/tmp/wts/subagent-1" on branch "gv/subagent-1" because it has 2 unmerged commit(s).',
        };
      }
      if (method === 'session.create') {
        return { id: 'sess_new', projectId: 'proj_1', title: 'New terminal chat', driverId: 'native', status: 'idle', activeTurnId: null, createdAt: 1, updatedAt: 1 };
      }
      return {};
    });

    const cmds = new Map(createBuiltinSlashCommands().map((c) => [c.name, c]));
    const deleteCmd = cmds.get('delete')!;

    // 1. Without --force-worktree: does not pass forceDeleteWorktree and prints warning
    const out1: string[] = [];
    await deleteCmd.run(['sess_child'], makeCtx(client, out1));
    expect(calls[0]).toEqual({ method: 'session.delete', params: { sessionId: 'sess_child' } });
    expect(out1.join('')).toContain('Warning: Preserved managed worktree');

    // 2. With --force-worktree: passes forceDeleteWorktree: true
    const out2: string[] = [];
    await deleteCmd.run(['sess_child', '--force-worktree'], makeCtx(client, out2));
    expect(calls[1]).toEqual({
      method: 'session.delete',
      params: { sessionId: 'sess_child', forceDeleteWorktree: true },
    });
    expect(out2.join('')).not.toContain('Warning:');
  });

  test('/undo clearly reports when files were not restored because no git checkpoint exists', async () => {
    const client = makeFakeClient(async (method) => {
      if (method === 'session.rewind') {
        return { ok: true, removedMessages: 2, workspaceRestored: false };
      }
      return {};
    });
    const cmds = new Map(createBuiltinSlashCommands().map((c) => [c.name, c]));
    const out: string[] = [];
    await cmds.get('undo')!.run([], makeCtx(client, out));
    const rendered = out.join('');
    expect(rendered).toContain('files were not restored because no git checkpoint exists');
  });

  test('/hooks add supports --command, --http, --allow-internal, --async, and pattern hooks', async () => {
    const calls: Array<{ readonly method: string; readonly params: Record<string, unknown> }> = [];
    const client = makeFakeClient(async (method, params) => {
      calls.push({ method, params });
      if (method === 'hooks.register') {
        return { id: `hk_${calls.length}` };
      }
      return { rules: [] };
    });

    const cmds = new Map(createBuiltinSlashCommands().map((c) => [c.name, c]));
    const hooksCmd = cmds.get('hooks')!;

    // 1. Command hook
    const outCmd: string[] = [];
    await hooksCmd.run(['add', 'pre-tool', 'bash', 'deny', '--command', './scripts/check.sh', 'Check', 'bash'], makeCtx(client, outCmd));
    expect(calls[0]).toEqual({
      method: 'hooks.register',
      params: {
        name: 'pre-tool-bash',
        stage: 'pre-tool',
        toolPattern: 'bash',
        action: 'deny',
        message: 'Check bash',
        runner: 'command',
        command: './scripts/check.sh',
      },
    });
    expect(outCmd.join('')).toContain('Registered command hook');

    // 2. HTTP hook with --allow-internal and --async (default message when omitted)
    const outHttp: string[] = [];
    await hooksCmd.run(['add', 'post-turn', '*', 'warn', '--http', 'http://127.0.0.1:9000/hook', '--allow-internal', '--async'], makeCtx(client, outHttp));
    expect(calls[1]).toEqual({
      method: 'hooks.register',
      params: {
        name: 'post-turn-*',
        stage: 'post-turn',
        toolPattern: '*',
        action: 'warn',
        message: 'HTTP hook: http://127.0.0.1:9000/hook',
        runner: 'http',
        url: 'http://127.0.0.1:9000/hook',
        allowInternal: true,
        asyncBackground: true,
      },
    });
    expect(outHttp.join('')).toContain('Registered http hook');

    // 3. Rejects specifying both --command and --http
    const outBoth: string[] = [];
    await hooksCmd.run(['add', 'pre-tool', 'bash', 'deny', '--command', 'echo 1', '--http', 'https://example.com/h'], makeCtx(client, outBoth));
    expect(calls.length).toBe(2);
    expect(outBoth.join('')).toContain('not both');

    // 4. Classic pattern hook still works
    const outPat: string[] = [];
    await hooksCmd.run(['add', 'pre-tool', 'rm', 'deny', 'No', 'rm'], makeCtx(client, outPat));
    expect(calls[2]).toEqual({
      method: 'hooks.register',
      params: {
        name: 'pre-tool-rm',
        stage: 'pre-tool',
        toolPattern: 'rm',
        action: 'deny',
        message: 'No rm',
      },
    });
  });

  test('/compact uses in-place session.compact RPC (never session.create or turn.send), forwards focus, refreshes state, and formats outcomes', async () => {
    const calls: Array<{ readonly method: string; readonly params: Record<string, unknown> }> = [];
    const loadedSessions: string[] = [];
    let refreshCount = 0;
    let switchedSessionTo: string | null = null;

    let nextCompactResponse: {
      readonly ok: boolean;
      readonly messagesBefore: number;
      readonly messagesAfter: number;
      readonly compacted: boolean;
      readonly snapshotId?: string | undefined;
    } = {
      ok: true,
      messagesBefore: 14,
      messagesAfter: 4,
      compacted: true,
      snapshotId: 'cmp_snap_001',
    };

    class TrackingClient extends StubGoodVibesClient {
      override async loadSessionDetail(sessionId: string) {
        loadedSessions.push(sessionId);
        return super.loadSessionDetail(sessionId);
      }
    }

    const client = new TrackingClient(async (method, params) => {
      calls.push({ method, params });
      if (method === 'session.compact') {
        return nextCompactResponse;
      }
      throw new Error(`Unexpected RPC called by /compact: ${method}`);
    });

    const cmds = new Map(createBuiltinSlashCommands().map((c) => [c.name, c]));
    const compactCmd = cmds.get('compact')!;
    expect(compactCmd.summary).toBe('Compact conversation context in place (saving a restorable snapshot)');

    const makeCompactCtx = (output: string[]): SlashCommandContext => ({
      ...makeCtx(client, output),
      setSessionId: (id) => { switchedSessionTo = id; },
      refreshStatus: () => { refreshCount += 1; },
    });

    // 1. Argumentless /compact compacts in place and prints snapshot id
    const out1: string[] = [];
    await compactCmd.run([], makeCompactCtx(out1));
    expect(calls).toEqual([{ method: 'session.compact', params: { sessionId: 'sess_1' } }]);
    expect(loadedSessions).toEqual(['sess_1']);
    expect(refreshCount).toBe(1);
    expect(switchedSessionTo).toBeNull();
    expect(out1.join('')).toBe('Compacted conversation (14 -> 4 messages, snapshot cmp_snap_001).\n');

    // 2. /compact with focus instructions forwards trimmed focus and omits snapshot suffix when absent
    nextCompactResponse = {
      ok: true,
      messagesBefore: 10,
      messagesAfter: 3,
      compacted: true,
    };
    const out2: string[] = [];
    await compactCmd.run(['  preserve', 'auth', 'migration  '], makeCompactCtx(out2));
    expect(calls[1]).toEqual({
      method: 'session.compact',
      params: { sessionId: 'sess_1', focus: 'preserve auth migration' },
    });
    expect(loadedSessions).toEqual(['sess_1', 'sess_1']);
    expect(refreshCount).toBe(2);
    expect(switchedSessionTo).toBeNull();
    expect(out2.join('')).toBe('Compacted conversation (10 -> 3 messages).\n');

    // 3. Already-compact response prints clean no-op message
    nextCompactResponse = {
      ok: true,
      messagesBefore: 4,
      messagesAfter: 4,
      compacted: false,
    };
    const out3: string[] = [];
    await compactCmd.run(['   '], makeCompactCtx(out3));
    expect(calls[2]).toEqual({ method: 'session.compact', params: { sessionId: 'sess_1' } });
    expect(out3.join('')).toBe('Conversation is already compact (4 messages).\n');
    expect(calls.some((c) => c.method === 'session.create' || c.method === 'turn.send')).toBe(false);
  });
});
