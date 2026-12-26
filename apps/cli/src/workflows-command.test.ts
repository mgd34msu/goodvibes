import { describe, expect, test } from 'bun:test';
import { createInitialClientState, GoodVibesClient, type ClientRuntimeState } from '@goodvibes/client-runtime';
import { createBuiltinSlashCommands, type SlashCommandContext } from './commands.ts';

class StubCliClient extends GoodVibesClient {
  private readonly stubState: ClientRuntimeState;
  private readonly stubHandler: (method: string, params: Record<string, unknown>) => Promise<unknown>;

  constructor(handler: (method: string, params: Record<string, unknown>) => Promise<unknown>) {
    super({ wsUrl: 'ws://127.0.0.1:4878/ws' });
    this.stubHandler = handler;
    this.stubState = createInitialClientState();
  }

  override getState(): ClientRuntimeState {
    return this.stubState;
  }

  override async call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
    return (await this.stubHandler(method, params ?? {})) as T;
  }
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

describe('/workflows slash command non-blocking start and --wait flag', () => {
  test('/workflows run defaults to non-blocking workflows.start and --wait polls workflows.runDetail without blocking RPC timeout', async () => {
    const calls: Array<{ readonly method: string; readonly params: Record<string, unknown> }> = [];
    const client = new StubCliClient(async (method, params) => {
      calls.push({ method, params });
      if (method === 'workflows.start') {
        return { runId: 'wfrun_start_1', workflowId: params['workflowId'], status: 'running' };
      }
      if (method === 'workflows.runDetail') {
        return { runId: String(params['runId']), workflowId: 'release-check', status: 'completed' };
      }
      return {};
    });

    const cmds = new Map(createBuiltinSlashCommands().map((c) => [c.name, c]));
    const wfCmd = cmds.get('workflows')!;

    // 1. Default `/workflows run <id>` uses non-blocking workflows.start
    const out1: string[] = [];
    await wfCmd.run(['run', 'release-check'], makeCtx(client, out1));
    expect(calls[0]).toEqual({ method: 'workflows.start', params: { workflowId: 'release-check', from: { sessionId: 'sess_1' } } });
    expect(out1.join('')).toContain('The workflow has started (wfrun_start_1).');

    // 2. `/workflows run <id> --wait` calls workflows.start + workflows.runDetail (never blocking workflows.run)
    const out2: string[] = [];
    await wfCmd.run(['run', 'release-check', '--wait'], makeCtx(client, out2));
    expect(calls.some((c) => c.method === 'workflows.run')).toBe(false);
    expect(calls.some((c) => c.method === 'workflows.runDetail' && c.params['runId'] === 'wfrun_start_1')).toBe(true);
    expect(out2.join('')).toContain("The workflow's run wfrun_start_1: completed");

    // 3. `/workflows run --wait <id>` also works
    const out3: string[] = [];
    await wfCmd.run(['run', '--wait', 'release-check'], makeCtx(client, out3));
    expect(out3.join('')).toContain("The workflow's run wfrun_start_1: completed");

    // 4. `/workflows run` with no workflow ID prints usage and makes no RPC call
    const callsBeforeUsage = calls.length;
    const out4: string[] = [];
    await wfCmd.run(['run'], makeCtx(client, out4));
    expect(calls.length).toBe(callsBeforeUsage);
    expect(out4.join('')).toContain('Usage: /workflows run <id> [--wait]');
  });
});
