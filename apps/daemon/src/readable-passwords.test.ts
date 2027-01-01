import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GoodVibesClient } from '@goodvibes/client-runtime';
import type { SessionRecord } from '@goodvibes/contracts';
import { startDaemon } from './server.ts';

test('a password in a file reaches the model and the conversation as it is, and does not stand in a support bundle', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gv-readable-'));
  const dataDir = join(root, 'data');
  const project = join(root, 'project');
  mkdirSync(dataDir);
  mkdirSync(project);
  const config = `db:\n  password: ${['Zq7', 'passWort', '9x'].join('-')}\n  token: ${['ghp', 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'].join('_')}\n`;
  const [password = '', token = ''] = [...config.matchAll(/: (\S+)$/gm)].map((m) => m[1]);
  writeFileSync(join(project, 'config.yml'), config);

  const requests: string[] = [];
  const model = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      if (req.method === 'GET') return new Response(null, { status: 404 });
      requests.push(await req.text());
      const asksForFile = requests.length === 1;
      const delta = asksForFile
        ? { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'read', arguments: '{"path":"config.yml"}' } }] }
        : { content: `The password is ${password} and the token ${token}.` };
      const events = [{ choices: [{ index: 0, delta }] }, { choices: [{ index: 0, delta: {}, finish_reason: asksForFile ? 'tool_calls' : 'stop' }] }];
      return new Response(`${events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('')}data: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  writeFileSync(join(dataDir, 'providers.json'), JSON.stringify({
    providers: [{ id: 'stand-in', displayName: 'Stand-in', protocol: 'openai', baseUrl: `http://127.0.0.1:${model.port}/v1`, localOnly: true, defaultModels: ['stand-in/one'] }],
  }));
  const daemon = await startDaemon({ port: 0, dataDir, writeDiscoveryFile: false, managedPolicy: null });
  const client = new GoodVibesClient({ wsUrl: daemon.wsUrl, token: daemon.token, reconnect: false });
  try {
    await client.connect();
    const { id: projectId } = await client.call<{ id: string }>('project.upsert', { name: 'project', path: project });
    const { id: sessionId } = await client.call<SessionRecord>('session.create', { projectId, title: 'Login', model: 'stand-in/one' });
    const ended = new Promise<string>((resolve) => {
      client.subscribeEvents(({ event }) => {
        if (event.type === 'turn.completed' || event.type === 'turn.failed') resolve(event.type);
      });
    });
    await client.call('turn.send', { sessionId, content: 'What is the password?' });
    expect(await ended).toBe('turn.completed');

    const answered = (JSON.parse(requests[1]!) as { messages: { role: string; content: string }[] }).messages.find((m) => m.role === 'tool');
    expect(answered?.content).toContain(`password: ${password}`);
    expect(answered?.content).toContain(`token: ${token}`);
    expect(daemon.sink.listMessages(sessionId).at(-1)?.content).toBe(`The password is ${password} and the token ${token}.`);

    await client.call('modules.setEnabled', { moduleId: 'mod-observe', enabled: true });
    const bundle = JSON.stringify(await client.call('support.bundle', { note: config }));
    expect(bundle).toContain('password: [REDACTED');
    expect(bundle).not.toContain(password);
    expect(bundle).not.toContain(token);
  } finally {
    client.disconnect();
    await daemon.stop();
    model.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
});
