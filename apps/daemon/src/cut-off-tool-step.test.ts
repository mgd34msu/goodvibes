import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAY_HAVE_BEEN_DONE } from '@goodvibes/contracts';
import { startDaemon, type RunningDaemon } from './server.ts';

test('A command of a workflow that the end of GoodVibes cut off is not run a second time', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gv-cut-off-step-'));
  const start = (): Promise<RunningDaemon> => startDaemon({ port: 0, dataDir: join(root, 'data'), writeDiscoveryFile: false, managedPolicy: null });
  const call = async (daemon: RunningDaemon, method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const answer = await daemon.registry.invoke(method, params);
    if (!answer.ok) throw new Error(answer.message);
    return answer.result as Record<string, unknown>;
  };
  let daemon = await start();
  try {
    await call(daemon, 'modules.setEnabled', { moduleId: 'mod-workflows', enabled: true });
    await call(daemon, 'settings.set', { key: 'permissions.mode', value: 'yolo' });
    const { id: projectId } = daemon.engine.upsertProject({ name: 'p', path: root });
    await call(daemon, 'workflows.define', {
      id: 'push', name: 'Push', projectId,
      steps: [{ id: 's', name: 'S', kind: 'tool', prompt: 'x', toolName: 'exec', toolInput: { command: 'echo pushed >> log; sleep 600' }, retry: { maxAttempts: 3, backoffMs: 1 } }],
    });
    const { runId } = await call(daemon, 'workflows.start', { workflowId: 'push' });
    const written = (): string => { try { return readFileSync(join(root, 'log'), 'utf8'); } catch { return ''; } };
    while (written() === '') await new Promise<void>((resolve) => { setImmediate(resolve); });
    await daemon.stop();

    daemon = await start();
    let run: Record<string, unknown>;
    do {
      await new Promise<void>((resolve) => { setImmediate(resolve); });
      run = await call(daemon, 'workflows.runDetail', { runId });
    } while (run['status'] === 'running' || run['status'] === 'interrupted');
    expect(run['results']).toMatchObject([{ status: 'failed', error: MAY_HAVE_BEEN_DONE }]);
    expect(written()).toBe('pushed\n');
  } finally {
    await daemon.stop();
    rmSync(root, { recursive: true, force: true });
  }
});
