import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GoodVibesClient } from '@goodvibes/client-runtime';
import type { AgentDriver } from '@goodvibes/driver-core';
import { startDaemon } from './server.ts';

const capabilities = { streaming: true, tools: true, steer: false, rollback: false, usageProbe: false };

test('workflows, schedules and triggers work in the project they were made in, not in the one used last', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gv-work-project-'));
  for (const name of ['data', 'one', 'two', 'elsewhere']) mkdirSync(join(root, name));
  const workedIn = new Map<string, string>();
  const driver: AgentDriver = {
    id: 'native',
    displayName: 'Stub',
    capabilities,
    async probeStatus() {
      return { id: 'native', displayName: 'Stub', installed: true, authenticated: true, models: ['openai/gpt-5'], capabilities };
    },
    async startSession(opts) {
      return {
        driverId: 'native',
        sessionId: opts.sessionId,
        async sendTurn(prompt, callbacks) {
          workedIn.set(prompt.split('\n')[0] ?? '', opts.cwd);
          callbacks.onDelta('ok');
          return { content: 'ok', cancelled: false };
        },
        async interrupt() {},
        async stop() {},
      };
    },
  };
  const daemon = await startDaemon({
    port: 0,
    host: '127.0.0.1',
    dataDir: join(root, 'data'),
    dbPath: join(root, 'data', 'goodvibes.db'),
    writeDiscoveryFile: false,
    customDrivers: [driver],
  });
  const client = new GoodVibesClient({ wsUrl: daemon.wsUrl, token: daemon.token, reconnect: false });
  try {
    await client.connect();
    for (const moduleId of ['mod-workflows', 'mod-schedules', 'mod-triggers']) {
      await client.call('modules.setEnabled', { moduleId, enabled: true });
    }
    const one = await client.call<{ id: string }>('project.upsert', { name: 'one', path: join(root, 'one') });
    const two = await client.call<{ id: string }>('project.upsert', { name: 'two', path: join(root, 'two') });
    const inOne = await client.call<{ id: string }>('session.create', { projectId: one.id, title: 'in one' });
    const inTwo = await client.call<{ id: string }>('session.create', { projectId: two.id, title: 'in two' });

    const settled = (sessionIsOther: (sessionId: string) => boolean): Promise<void> => new Promise((resolve) => {
      const unsub = client.subscribeEvents((env) => {
        if (env.event.type !== 'turn.completed' || !env.sessionId || !sessionIsOther(env.sessionId)) return;
        unsub();
        resolve();
      });
    });
    const steps = [{ id: 's', name: 's', prompt: 'workflow step' }];
    await client.call('workflows.define', { id: 'made-in-one', name: 'w', from: { cwd: join(root, 'one') }, steps });
    await client.call('triggers.create', { name: 't', from: { sessionId: inOne.id }, eventType: 'turn.completed', actionPrompt: 'trigger prompt' });
    const schedule = await client.call<{ projectId?: string }>('schedules.create', {
      name: 'soon', from: { projectId: one.id }, kind: 'at', runAt: Date.now() + 86_400_000, prompt: 'x',
    });
    expect(schedule.projectId).toBe(one.id);

    const triggered = settled((id) => id !== inTwo.id);
    await client.call('turn.send', { sessionId: inTwo.id, content: 'work in two' });
    await triggered;
    expect(workedIn.get('work in two')).toBe(join(root, 'two'));
    expect(workedIn.get('trigger prompt')).toBe(join(root, 'one'));

    const run = await client.call<{ projectId?: string; status: string }>('workflows.run', { workflowId: 'made-in-one', from: { cwd: join(root, 'two') } });
    expect(run).toMatchObject({ projectId: one.id, status: 'completed' });
    expect([...workedIn].find(([prompt]) => prompt.startsWith('workflow step'))?.[1]).toBe(join(root, 'one'));

    // One without a project runs where it is started, and never in a guessed project.
    await client.call('workflows.define', { id: 'free', name: 'f', steps });
    expect(await client.call<{ projectId?: string }>('workflows.run', { workflowId: 'free', from: { sessionId: inOne.id } })).toMatchObject({ projectId: one.id });
    await expect(client.call('workflows.run', { workflowId: 'free', from: { cwd: join(root, 'elsewhere') } })).rejects.toThrow('is not a project yet');
    client.disconnect();
  } finally {
    await daemon.stop();
    rmSync(root, { recursive: true, force: true });
  }
});
