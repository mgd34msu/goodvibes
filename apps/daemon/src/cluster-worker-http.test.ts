import { expect, test } from 'bun:test';
import { z } from 'zod';
import type { NamedCall } from '@goodvibes/client-runtime/remote-service-call';
import { defineModule } from '@goodvibes/contracts';
import { EventSink, ModuleRegistry } from '@goodvibes/kernel';
import type { ClusterNodeRecord } from '@goodvibes/mod-cluster';
import { postToWorker } from './cluster-worker-http.ts';

const RequestSchema = z.object({ method: z.string(), params: z.record(z.unknown()), callId: z.string().optional() });
const FollowSchema = z.object({ callId: z.string(), method: z.string(), waitMs: z.number() });

test('a step on a machine behind a proxy that cuts its request is done once, and by another machine only when it never got there', async () => {
  const sink = new EventSink(':memory:');
  const registry = new ModuleRegistry(sink);
  const work = Promise.withResolvers<string>();
  let begun = 0;
  await registry.register(defineModule({
    manifest: { id: 'mod-steps', name: 'Steps', version: '1.0.0', kind: 'plugin', description: 'Runs steps', capabilities: ['workflows.executeStep'] },
    setup(ctx) {
      ctx.registerRpc({
        method: 'workflows.executeStep',
        riskClass: 'exec',
        description: 'Run a step',
        isAwaitedForDays: true,
        inputSchema: z.object({}),
        handler: () => {
          begun += 1;
          return work.promise;
        },
      });
    },
  }));
  const service = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: async (req) => {
      const { method, params, callId } = RequestSchema.parse(await req.json());
      if (method === 'calls.follow') {
        work.resolve('done there');
        const asked = FollowSchema.parse(params);
        return Response.json({ ok: true, result: await registry.followCall('owner', asked.callId, asked.method, asked.waitMs) });
      }
      if (method === 'calls.stop') return Response.json({ ok: true, result: { stopped: registry.stopCall('owner', String(params['callId'])) } });
      void registry.invoke(method, params, undefined, undefined, 'owner', callId);
      return new Response('<html>A timeout occurred</html>', { status: 524 });
    },
  });
  const node: ClusterNodeRecord = {
    id: 'desk', label: 'Desk', endpoint: `http://127.0.0.1:${service.port}`, capabilities: [], loadScore: 0, draining: false,
    powerState: 'awake', lastHeartbeatAt: 0, online: true, createdAt: 0,
  };
  const step = (named: NamedCall): Promise<unknown> => postToWorker({
    find: () => node,
    label: node.label,
    token: 'made-up',
    method: 'workflows.executeStep',
    params: {},
    signal: undefined,
    named,
    silenceMs: Infinity,
    unreached: () => new Error('never got there'),
    lost: () => new Error('may be done there'),
  });
  try {
    expect(await step({ callId: 'cut' })).toBe('done there');
    // That machine was restarted since, and does not know of it any more.
    await expect(step({ callId: 'begun-long-ago', madeAt: Date.now() - 60_000 })).rejects.toThrow('may be done there');
    await expect(step({ callId: 'on-its-way', madeAt: Date.now() })).rejects.toThrow('never got there');
    // Should it get there after all, another machine has it by now.
    expect(await registry.invoke('workflows.executeStep', {}, undefined, undefined, 'owner', 'on-its-way')).toMatchObject({ ok: false });
    expect(begun).toBe(1);
  } finally {
    await service.stop(true);
    sink.close();
  }
});
