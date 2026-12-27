import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { GoodVibesClient } from '@goodvibes/client-runtime';
import { defineModule } from '@goodvibes/contracts';
import { startDaemon } from './server.ts';

test('without a WebSocket a call that takes long holds no connection of the browser, is done once and gets its answer', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'gv-calls-'));
  const daemon = await startDaemon({ host: '127.0.0.1', port: 0, dataDir, writeDiscoveryFile: false, managedPolicy: null });
  let letEnd = (): void => {};
  const mayEnd = new Promise<void>((resolve) => { letEnd = resolve; });
  const done: string[] = [];
  await daemon.registry.register(defineModule({
    manifest: { id: 'mod-slow', name: 'Slow', version: '1.0.0', kind: 'plugin', description: 'Waits as for a slow server', capabilities: [] },
    setup(ctx) {
      for (const riskClass of ['read', 'write'] as const) {
        ctx.registerRpc({
          method: `slow.${riskClass}`,
          riskClass,
          description: 'Waits as for a slow server',
          inputSchema: z.object({ fails: z.boolean() }),
          handler: async ({ fails }) => {
            await mayEnd;
            done.push(riskClass);
            if (fails) throw new Error('The server refused');
            return `${riskClass} is done`;
          },
        });
      }
    },
  }));

  const letGo: Promise<Response>[] = [];
  const watched = Object.assign((input: string | URL | Request, init?: RequestInit) => {
    const answer = fetch(input, init);
    if (typeof init?.body === 'string' && init.body.includes('"slow.')) letGo.push(answer);
    return answer;
  }, { preconnect: fetch.preconnect });
  const client = new GoodVibesClient({
    wsUrl: daemon.wsUrl, httpBaseUrl: daemon.url, token: daemon.token, transport: 'sse', textsOnce: true, showsFiles: true, fetchImpl: watched,
  });
  try {
    await client.connect();
    const calls = [['slow.read', false], ['slow.write', false], ['slow.write', true]] as const;
    const answers = Promise.allSettled(calls.map(([method, fails]) => client.call(method, { fails })));
    expect((await Promise.all(letGo)).map(({ status }) => status)).toEqual([202, 202, 202]);
    expect(done).toEqual([]);
    letEnd();
    expect(await answers).toEqual([
      { status: 'fulfilled', value: 'read is done' },
      { status: 'fulfilled', value: 'write is done' },
      { status: 'rejected', reason: expect.objectContaining({ message: 'The server refused' }) },
    ]);
    expect(done.toSorted()).toEqual(['read', 'write', 'write']);
  } finally {
    letEnd();
    client.dispose();
    await daemon.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
