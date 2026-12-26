import { describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { createInitialClientState, GoodVibesClient, type ClientRuntimeState } from '@goodvibes/client-runtime';
import { buildSlashCommandMap, createBuiltinSlashCommands, type SlashCommandContext } from './commands.ts';

interface RpcCall {
  readonly method: string;
  readonly params: Record<string, unknown>;
}

class MockCommandClient extends GoodVibesClient {
  readonly calls: RpcCall[] = [];
  private readonly handlers: Record<string, (params: Record<string, unknown>) => unknown>;
  private readonly state: ClientRuntimeState = {
    ...createInitialClientState(),
    connection: 'connected',
  };

  constructor(handlers: Record<string, (params: Record<string, unknown>) => unknown> = {}) {
    super({ wsUrl: 'ws://127.0.0.1:1/ws', token: 'stub', reconnect: false });
    this.handlers = handlers;
  }

  override getState(): ClientRuntimeState {
    return this.state;
  }

  override async call<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    this.calls.push({ method, params });
    const fn = this.handlers[method];
    return (fn ? fn(params) : {}) as T;
  }
}

function makeCtx(client: GoodVibesClient, cwd = '/tmp/gv-project'): { readonly ctx: SlashCommandContext; readonly output: () => string } {
  let out = '';
  const ctx: SlashCommandContext = {
    client,
    sessionId: 'sess_main',
    projectId: 'proj_1',
    cwd,
    nextCheckpointNum: () => 1,
    write: (text) => {
      out += text;
    },
    toggleAgentPane: () => true,
    setSessionId: () => {},
    setTheme: () => {},
    exit: () => {},
  };
  return { ctx, output: () => out };
}

describe('R425 /delegate cluster placement & /trust /untrust slash commands', () => {
  const map = buildSlashCommandMap(createBuiltinSlashCommands());

  test('/delegate forwards --node, repeatable/comma --capability, and --no-fallback-local to delegate.spawn', async () => {
    const client = new MockCommandClient({
      'delegate.spawn': () => ({ sessionId: 'sess_sub_1', hostNodeId: 'node_1', hostName: 'worker-gpu-1' }),
    });
    const { ctx, output } = makeCtx(client);
    const cmd = map.get('delegate')!;
    await cmd.run(
      ['--node', 'worker-gpu-1', '--capability', 'gpu,docker', '--capability=nvme', '--no-fallback-local', 'Train', 'Model', '::', 'Run', 'training', 'job'],
      ctx,
    );

    expect(client.calls).toHaveLength(1);
    expect(client.calls[0]).toEqual({
      method: 'delegate.spawn',
      params: {
        projectId: 'proj_1',
        parentSessionId: 'sess_main',
        title: 'Train Model',
        prompt: 'Run training job',
        targetNodeId: 'worker-gpu-1',
        placement: {
          nodeId: 'worker-gpu-1',
          requiredCapabilities: ['gpu', 'docker', 'nvme'],
          fallbackLocal: false,
        },
      },
    });
    expect(output()).toContain('sess_sub_1');
    expect(output()).toContain('worker-gpu-1');
  });

  test('/delegate without placement flags keeps clean payload without targetNodeId/placement', async () => {
    const client = new MockCommandClient({
      'delegate.spawn': () => ({ sessionId: 'sess_sub_2' }),
    });
    const { ctx } = makeCtx(client);
    await map.get('delegate')!.run(['Docs', 'Pass', '::', 'Audit', 'README'], ctx);

    expect(client.calls).toHaveLength(1);
    expect(client.calls[0]).toEqual({
      method: 'delegate.spawn',
      params: {
        projectId: 'proj_1',
        parentSessionId: 'sess_main',
        title: 'Docs Pass',
        prompt: 'Audit README',
      },
    });
  });

  test('/trust and /untrust call workspace.trust.set with resolved path and trusted boolean', async () => {
    const client = new MockCommandClient({
      'workspace.trust.set': () => ({ ok: true }),
    });
    const { ctx, output } = makeCtx(client, '/workspace/repo');

    const trustCmd = map.get('trust');
    const untrustCmd = map.get('untrust');
    expect(trustCmd).toBeDefined();
    expect(untrustCmd).toBeDefined();

    await trustCmd!.run([], ctx);
    await trustCmd!.run(['packages/app'], ctx);
    await untrustCmd!.run([], ctx);
    await untrustCmd!.run(['/other/dir'], ctx);

    expect(client.calls).toEqual([
      { method: 'workspace.trust.set', params: { path: '/workspace/repo', trusted: true } },
      { method: 'workspace.trust.set', params: { path: resolve('/workspace/repo', 'packages/app'), trusted: true } },
      { method: 'workspace.trust.set', params: { path: '/workspace/repo', trusted: false } },
      { method: 'workspace.trust.set', params: { path: '/other/dir', trusted: false } },
    ]);
    expect(output()).toContain('GoodVibes trusts this folder now: /workspace/repo');
    expect(output()).toContain("GoodVibes doesn't trust this folder any more: /other/dir");
  });
});
