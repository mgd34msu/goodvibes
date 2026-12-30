import { describe, expect, test } from 'bun:test';
import { createBuiltinCoreTools, type DelegateToolRequest } from './index.ts';

describe('delegate core tool cluster placement parameters', () => {
  test('forwards targetNodeId, requiredCapabilities, and fallbackLocal into onDelegate placement', async () => {
    const received: DelegateToolRequest[] = [];
    const tools = createBuiltinCoreTools({
      onDelegate: async (req) => {
        received.push(req);
        return {
          sessionId: 'sess_remote_child',
          status: 'running',
          hostNodeId: req.targetNodeId ?? 'worker-auto-1',
          summary: 'Dispatched',
        };
      },
    });

    const delegateTool = tools.find((t) => t.name === 'delegate');
    expect(delegateTool).toBeDefined();

    const parsed = delegateTool!.inputSchema.parse({
      title: 'GPU benchmark',
      prompt: 'Run matrix suite',
      driverId: 'native',
      targetNodeId: 'worker-gpu-9',
      requiredCapabilities: ['gpu', 'cuda'],
      fallbackLocal: false,
    });

    const controller = new AbortController();
    const res = await delegateTool!.execute(parsed, {
      sessionId: 'sess_parent_1',
      workspaceRoot: '/tmp',
      signal: controller.signal,
    });

    expect(res.ok).toBe(true);
    expect(res.output).toContain('sess_remote_child');
    expect(res.output).toContain('node=worker-gpu-9');
    expect(received).toEqual([
      {
        parentSessionId: 'sess_parent_1',
        folder: '/tmp',
        title: 'GPU benchmark',
        prompt: 'Run matrix suite',
        driverId: 'native',
        targetNodeId: 'worker-gpu-9',
        placement: {
          nodeId: 'worker-gpu-9',
          requiredCapabilities: ['gpu', 'cuda'],
          fallbackLocal: false,
        },
        signal: controller.signal,
      },
    ]);
  });

  test('omits placement when no cluster placement parameters are supplied', async () => {
    const received: DelegateToolRequest[] = [];
    const tools = createBuiltinCoreTools({
      onDelegate: async (req) => {
        received.push(req);
        return { sessionId: 'sess_local_child', status: 'running' };
      },
    });
    const delegateTool = tools.find((t) => t.name === 'delegate')!;
    const parsed = delegateTool.inputSchema.parse({
      title: 'Local review',
      prompt: 'Inspect diff',
    });
    const { signal } = new AbortController();
    const res = await delegateTool.execute(parsed, {
      sessionId: 'sess_parent_2',
      workspaceRoot: '/tmp',
      signal,
    });

    expect(res.ok).toBe(true);
    expect(received).toEqual([
      {
        parentSessionId: 'sess_parent_2',
        folder: '/tmp',
        title: 'Local review',
        prompt: 'Inspect diff',
        signal,
      },
    ]);
  });
});
