import { expect, test } from 'bun:test';
import { OpenCodeAgentDriver } from './index.ts';

type Rule = { readonly permission: string; readonly pattern: string; readonly action: string };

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
