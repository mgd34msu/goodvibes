import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GoodVibesClient } from '@goodvibes/client-runtime';
import { startDaemon } from './server.ts';

interface ModelRequest {
  readonly messages: ReadonlyArray<{ readonly role: string; readonly content: unknown }>;
  readonly tools: ReadonlyArray<{ readonly function: { readonly name: string } }>;
}

test('two projects at work at the same time each get their own MCP servers and skills', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gv-two-projects-'));
  mkdirSync(join(root, 'data'));
  for (const name of ['one', 'two']) {
    const folder = join(root, name, '.goodvibes', 'skills', 'deploy');
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'SKILL.md'), `---\nname: deploy\ndescription: the way of ${name}\n---\nsteps of ${name}\n`);
  }
  const mcp = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      if (req.method !== 'POST') return new Response(null, { status: 405 });
      const { id, method } = await req.json() as { id?: number; method: string };
      if (id === undefined) return new Response(null, { status: 202 });
      const result = method === 'initialize'
        ? { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'stub', version: '1' } }
        : { tools: [{ name: 'look', inputSchema: { type: 'object', properties: {} } }] };
      return Response.json({ jsonrpc: '2.0', id, result });
    },
  });
  const requests: ModelRequest[] = [];
  const bothAsked = Promise.withResolvers<void>();
  const model = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const body = await req.json() as ModelRequest;
      requests.push(body);
      if (requests.length === 2) bothAsked.resolve();
      await bothAsked.promise;
      const isAnswered = body.messages.some((message) => message.role === 'tool');
      const calls = ['skills_read', 'mcp__docs-one__look'].map((name, index) => ({
        index, id: `call_${index}`, type: 'function', function: { name, arguments: '{"id":"deploy"}' },
      }));
      const delta = isAnswered ? { role: 'assistant', content: 'done' } : { role: 'assistant', tool_calls: calls };
      const events = [{ choices: [{ index: 0, delta }] }, { choices: [{ index: 0, delta: {}, finish_reason: isAnswered ? 'stop' : 'tool_calls' }] }];
      return new Response(`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')}data: [DONE]\n\n`, {
        headers: { 'content-type': 'text/event-stream' },
      });
    },
  });
  process.env['OPENAI_BASE_URL'] = `http://127.0.0.1:${model.port}/v1`;
  process.env['OPENAI_API_KEY'] = 'stub';
  const daemon = await startDaemon({ port: 0, host: '127.0.0.1', dataDir: join(root, 'data'), writeDiscoveryFile: false, managedPolicy: null });
  const client = new GoodVibesClient({ wsUrl: daemon.wsUrl, token: daemon.token, reconnect: false });
  try {
    await client.connect();
    await client.call('autonomy.set', { level: 'max' });
    await client.call('modules.setEnabled', { moduleId: 'mod-skills', enabled: true });
    const sessions = await Promise.all(['one', 'two'].map(async (name) => {
      const path = join(root, name);
      const project = await client.call<{ id: string }>('project.upsert', { name, path });
      await client.call('workspace.trust.set', { path, trusted: true });
      await client.call('mcp.servers.add', { id: `docs-${name}`, transport: 'http', url: `http://127.0.0.1:${mcp.port}/${name}`, project: path });
      return client.call<{ id: string }>('session.create', { projectId: project.id, title: name, driverId: 'native', model: 'openai/gpt-5.4' });
    }));
    const done = Promise.withResolvers<void>();
    const running = new Set(sessions.map((session) => session.id));
    client.subscribeEvents((env) => {
      if (env.event.type !== 'turn.completed' && env.event.type !== 'turn.failed') return;
      running.delete(env.sessionId ?? '');
      if (running.size === 0) done.resolve();
    });
    await Promise.all(sessions.map((session) => client.call('turn.send', { sessionId: session.id, content: `work in ${session.id}` })));
    await done.promise;

    for (const [index, own, other] of [[0, 'one', 'two'], [1, 'two', 'one']] as const) {
      const ofSession = requests.filter((request) => JSON.stringify(request.messages).includes(`work in ${sessions[index]!.id}`));
      expect(ofSession.length).toBe(2);
      expect(ofSession[0]!.tools.map((tool) => tool.function.name).filter((name) => name.startsWith('mcp_'))).toEqual([`mcp__docs-${own}__look`]);
      const answered = JSON.stringify(ofSession[1]!.messages);
      expect(answered).toContain(`the way of ${own}`);
      expect(answered).toContain(`steps of ${own}`);
      expect(answered).not.toContain(`of ${other}`);
      expect(answered.includes('Unknown tool')).toBe(own === 'two');
    }
    client.disconnect();
  } finally {
    await daemon.stop();
    await Promise.all([model.stop(true), mcp.stop(true)]);
    rmSync(root, { recursive: true, force: true });
  }
});
