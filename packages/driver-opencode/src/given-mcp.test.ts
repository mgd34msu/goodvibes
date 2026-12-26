import { expect, test } from 'bun:test';
import { OpenCodeAgentDriver } from './index.ts';

type Rule = { readonly permission: string; readonly pattern: string; readonly action: string };

test('an OpenCode that cannot reach this computer gets the servers through a terminal, which shows nothing of them and is gone in the end', async () => {
  const tickets = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: async (request) => new Response(`${request.headers.get('authorization')} ${request.headers.get('mcp-session-id')} ${await request.text()}`),
  });
  const given: { url: string; headers: Record<string, string> }[] = [];
  let program: Bun.Subprocess | undefined;
  let shown = '';
  let show: ((text: string) => void) | undefined;
  const openCode = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: async (request, server) => {
      const { pathname } = new URL(request.url);
      if (pathname === '/pty/pty_1/connect') return server.upgrade(request) ? undefined : new Response('', { status: 400 });
      const text = await request.text();
      const body = (text ? JSON.parse(text) : {}) as { name: string; config: (typeof given)[number]; command: string; args: string[]; cwd: string; env: Record<string, string> };
      switch (`${request.method} ${pathname}`) {
        case 'GET /global/health': return Response.json({ healthy: true, version: '1.19.5' });
        case 'GET /mcp': return Response.json({});
        case 'POST /mcp': {
          const isReached = !body.config.url.startsWith(tickets.url.origin);
          if (isReached) given.push(body.config);
          return Response.json({ [body.name]: isReached ? { status: 'connected' } : { status: 'failed', error: 'no connection' } });
        }
        case 'POST /session': return Response.json({ id: 'ses_1' });
        case 'POST /pty':
          program = Bun.spawn([body.command, ...body.args], {
            cwd: body.cwd,
            env: { ...process.env, ...body.env },
            terminal: {
              data: (_terminal, bytes) => {
                const said = Buffer.from(bytes).toString('latin1');
                shown += said;
                show?.(said);
              },
            },
          });
          return Response.json({ id: 'pty_1' });
        case 'DELETE /pty/pty_1':
          program?.kill('SIGKILL');
          return Response.json(true);
        default: return new Response('', { status: 404 });
      }
    },
    websocket: {
      open: (socket) => {
        if (shown) socket.send(shown);
        show = (text) => { socket.send(text); };
      },
      message: (_socket, text) => { program?.terminal?.write(text); },
    },
  });
  try {
    const driver = new OpenCodeAgentDriver({ server: { address: openCode.url.origin } });
    const session = await driver.startSession({
      sessionId: 'far', cwd: '/tmp', permissionMode: 'ask',
      mcpServers: [{ id: 'tickets', url: `${tickets.url.origin}/mcp`, headers: { authorization: 'for-tickets' } }],
    });
    const [{ url, headers } = { url: '', headers: {} }] = given;
    const question = 'who has it? '.repeat(40_000);
    const answer = await fetch(url, { method: 'POST', headers: { ...headers, 'mcp-session-id': 's1' }, body: question });
    expect(await answer.text() === `for-tickets s1 ${question}`).toBe(true);
    expect((await fetch(url, { method: 'POST', body: question })).status).toBe(401);
    expect(shown.length).toBeGreaterThan(question.length);
    for (const secret of [headers['authorization'] ?? '', 'for-tickets', 'who has it?']) expect(shown).not.toContain(secret);
    await session.stop();
    await program?.exited;
    expect(program?.signalCode).toBe('SIGKILL');
  } finally {
    program?.kill('SIGKILL');
    await Promise.all([openCode.stop(true), tickets.stop(true)]);
  }
});

test('two conversations in a server the user runs never have the tools of each other, and leave none behind', async () => {
  const listed = new Map<string, string>([['own', 'connected']]);
  const rules = new Map<string, Rule[]>();
  const answer = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const { pathname } = new URL(String(input));
    const body = (init?.body ? JSON.parse(String(init.body)) : {}) as { name: string; permission: Rule[] };
    const [, , id = '', action] = pathname.split('/');
    switch (`${init?.method} ${pathname.split('/')[1]}${action ? ` ${action}` : ''}`) {
      case 'GET global': return Response.json({ healthy: true, version: '1.19.5' });
      case 'GET mcp': return Response.json(Object.fromEntries([...listed].map(([name, status]) => [name, { status }])));
      case 'POST mcp':
        listed.set(body.name, 'connected');
        return Response.json({ [body.name]: { status: 'connected' } });
      case 'POST mcp disconnect':
        listed.set(id, 'disabled');
        return Response.json(true);
      case 'POST session': {
        const made = `ses_${rules.size + 1}`;
        rules.set(made, body.permission);
        return Response.json({ id: made });
      }
      case 'PATCH session':
        rules.get(id)?.push(...body.permission);
        return Response.json({ id });
      default: return new Response('', { status: 404 });
    }
  };
  const driver = new OpenCodeAgentDriver({ server: { address: 'http://127.0.0.1:14098' }, fetchImpl: answer });
  const start = (sessionId: string) => driver.startSession({
    sessionId, cwd: '/tmp', permissionMode: 'ask', mcpServers: [{ id: 'tickets', url: 'http://127.0.0.1:9/mcp' }],
  });
  /** What OpenCode does with a tool: the last rule that matches decides. */
  const effect = (session: string, tool: string): string | undefined => rules.get(session)
    ?.findLast(({ permission }) => permission === '*' || (permission.endsWith('*') && tool.startsWith(permission.slice(0, -1))))?.action;

  const first = await start('one');
  const second = await start('two');
  expect([...listed.keys()]).toEqual(['own', 'gv1_tickets', 'gv2_tickets']);
  expect(['gv1_tickets_find', 'gv2_tickets_find', 'own_find'].map((tool) => effect('ses_1', tool))).toEqual(['ask', 'deny', 'ask']);
  expect(['gv1_tickets_find', 'gv2_tickets_find', 'own_find'].map((tool) => effect('ses_2', tool))).toEqual(['deny', 'ask', 'ask']);

  await first.stop();
  expect(listed.get('gv2_tickets')).toBe('connected');
  await second.stop();
  expect([...listed]).toEqual([['own', 'connected'], ['gv1_tickets', 'disabled'], ['gv2_tickets', 'disabled']]);
});
