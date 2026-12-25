import { expect, test } from 'bun:test';
import type { SignInStep } from '@goodvibes/contracts';
import type { SignInStage } from '@goodvibes/driver-core';
import { CodexAgentDriver, type CodexSubprocessLike } from './index.ts';

type Message = Readonly<Record<string, unknown>>;

/** A stand-in for `codex app-server` that answers with what `answer` gives, or with the error it throws. */
function standIn(asked: Message[], answer: (method: string, params: Message, notify: (method: string, params: Message) => void) => Message): CodexSubprocessLike {
  let output: ReadableStreamDefaultController<Uint8Array> | undefined;
  const exited = Promise.withResolvers<number>();
  const send = (message: Message): void => { output?.enqueue(new TextEncoder().encode(`${JSON.stringify(message)}\n`)); };
  return {
    stdin: {
      write(data: string | Uint8Array): void {
        const message: { id?: number; method: string; params: Message } = JSON.parse(typeof data === 'string' ? data : new TextDecoder().decode(data));
        asked.push({ method: message.method, ...message.params });
        if (message.id === undefined) return;
        try {
          send({ id: message.id, result: answer(message.method, message.params, (method, params) => send({ method, params })) });
        } catch (err) {
          send({ id: message.id, error: { code: -32602, message: String(err) } });
        }
      },
    },
    stdout: new ReadableStream<Uint8Array>({ start(controller) { output = controller; } }),
    exited: exited.promise,
    kill() {
      try { output?.close(); } catch { /* closed already */ }
      exited.resolve(0);
    },
  };
}

test('a server of Codex\'s own settings that needs a sign-in is named, signed in to from another device, and left out when the user wants that', async () => {
  const asked: Message[] = [];
  let notify: (method: string, params: Message) => void = () => {};
  const returned: string[] = [];
  using page = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(request) {
      returned.push(new URL(request.url).search);
      notify('mcpServer/oauthLogin/completed', { name: 'docs', success: true });
      return new Response('done');
    },
  });
  const link = `https://login.example.com/authorize?state=st-1&redirect_uri=${encodeURIComponent(`http://127.0.0.1:${page.port}/callback`)}`;
  const driver = new CodexAgentDriver({
    spawnImpl: () => standIn(asked, (method, params, tell) => {
      notify = tell;
      if (method === 'thread/start') {
        if (JSON.stringify(params['config']).includes('removed')) throw new Error('invalid transport in `mcp_servers.removed`');
        tell('mcpServer/startupStatus/updated', { threadId: 'th-1', name: 'docs', status: 'failed', failureReason: 'reauthenticationRequired' });
        tell('mcpServer/startupStatus/updated', { threadId: 'th-1', name: 'files', status: 'failed', error: 'exited with code 1' });
        return { thread: { id: 'th-1' } };
      }
      if (method === 'turn/start') {
        queueMicrotask(() => tell('turn/completed', { threadId: 'th-1', turn: { id: 'tn-1', status: 'completed' } }));
        return { turn: { id: 'tn-1' } };
      }
      if (method === 'mcpServerStatus/list') return { data: [{ name: 'docs', runtimeStatus: 'failed' }] };
      if (method === 'mcpServer/oauth/login') return { authorizationUrl: link };
      return {};
    }),
  });
  const session = await driver.startSession({ sessionId: 's1', cwd: '/tmp', leftOutServers: ['tracker', 'removed', 'with.dot'] });
  // A server that is no longer in Codex's settings must not keep the conversation from starting.
  expect(asked.filter(({ method }) => method === 'thread/start').map(({ config }) => config)).toEqual([
    { 'mcp_servers.tracker.enabled': false, 'mcp_servers.removed.enabled': false },
    { 'mcp_servers.tracker.enabled': false },
  ]);

  const named: string[] = [];
  await session.sendTurn(
    'hello',
    { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => false, onServerNeedsSignIn: (name) => { named.push(name); } },
    new AbortController().signal,
  );
  expect(named).toEqual(['docs']);

  const steps: SignInStep[] = [];
  const refused: string[] = [];
  const stage: SignInStage = {
    signal: new AbortController().signal,
    show: (step) => { steps.push(step); },
    checking: () => {},
    answer: async (accept) => {
      const at = `127.0.0.1:${page.port}/callback`;
      for (const wrong of [`${at}?code=c-1&state=another`, `10.0.0.1:${page.port}/callback?code=c-1&state=st-1`, `${at}?state=st-1`]) {
        try { await accept({ kind: 'text', text: wrong }); } catch { refused.push(wrong); }
      }
      return accept({ kind: 'text', text: `${at}?code=c-1&state=st-1` });
    },
  };
  await session.signInToServer?.('docs', true)?.(stage);
  expect(steps).toEqual([{ kind: 'page', url: link, bringsBack: 'address' }]);
  expect(refused).toHaveLength(3);
  expect(returned).toEqual(['?code=c-1&state=st-1']);
  expect(asked.slice(-2)).toEqual([
    { method: 'mcpServerStatus/list', serverName: 'docs', threadId: 'th-1', detail: 'toolsAndAuthOnly' },
    { method: 'mcpServer/oauth/login', name: 'docs', threadId: 'th-1' },
  ]);
  await session.stop();
});
