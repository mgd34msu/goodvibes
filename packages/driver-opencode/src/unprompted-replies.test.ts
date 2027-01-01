import { expect, test } from 'bun:test';
import type { DriverOwnTurn, DriverTurnCallbacks } from '@goodvibes/driver-core';
import { OpenCodeAgentDriver } from './index.ts';

test('what OpenCode 1 writes after a helper reported is shown once, and a message sent meanwhile comes after it', async () => {
  const atWork = new Set<string>();
  const prompts: string[] = [];
  const asked: DriverOwnTurn[] = [];
  let isAsked = Promise.withResolvers<void>();
  const isFollowed = Promise.withResolvers<void>();
  let events: ReadableStreamDefaultController<string> | undefined;
  let streams = 0;
  const emit = (type: string, properties: Record<string, unknown> = {}): void => {
    events?.enqueue(`data: ${JSON.stringify({ type, properties: { sessionID: 'oc_root', ...properties } })}\n\n`);
  };
  const driver = new OpenCodeAgentDriver({
    baseUrl: 'http://127.0.0.1:41234',
    password: 'opencode-test-password-16',
    fetchImpl: async (input, init) => {
      const { pathname } = new URL(String(input));
      if (pathname === '/event') {
        streams += 1;
        const stream = new ReadableStream<string>({ start(controller) { events = controller; } });
        emit('server.connected');
        return new Response(stream.pipeThrough(new TextEncoderStream()), { headers: { 'content-type': 'text/event-stream' } });
      }
      if (pathname === '/session/status') {
        // Asked once more when the stream is open.
        if (streams === 2) isFollowed.resolve();
        return Response.json(Object.fromEntries([...atWork].map((id) => [id, { type: 'busy' }])));
      }
      if (pathname === '/session/oc_helper') return Response.json({ id: 'oc_helper', parentID: 'oc_root', title: 'Read the logs' });
      if (pathname === '/session' && init?.method === 'POST') return Response.json({ id: 'oc_root' });
      if (pathname === '/session/oc_root/message' && init?.method === 'POST') {
        prompts.push(String(init.body));
        if (prompts.length === 1) atWork.add('oc_helper');
        return Response.json({
          info: { id: `msg_reply_${prompts.length}`, role: 'assistant', parentID: `msg_user_${prompts.length}`, cost: 0.5, tokens: { input: 1, output: 1 } },
          parts: [{ type: 'text', text: `Answer ${prompts.length}` }],
        });
      }
      return new Response(null, { status: 404 });
    },
  });
  const session = await driver.startSession({
    sessionId: 'gv_1',
    cwd: '/tmp/ws',
    onOwnTurn: (turn) => {
      asked.push(turn);
      isAsked.resolve();
    },
  });
  let seen = '';
  const callbacks: DriverTurnCallbacks = {
    onDelta: (delta) => { seen += delta; },
    onToolCall: () => {},
    onToolResult: () => {},
    onApproval: async () => false,
  };
  const { signal } = new AbortController();
  const report = (id: string, reply: string): void => {
    emit('message.updated', { info: { id, role: 'user', sessionID: 'oc_root' } });
    emit('message.part.updated', { part: { id: `${id}_text`, messageID: id, type: 'text', synthetic: true, text: '<task id="oc_helper" state="error">' } });
    emit('session.status', { status: { type: 'busy' } });
    emit('message.updated', { info: { id: `${id}_reply`, role: 'assistant', sessionID: 'oc_root' } });
    emit('message.part.updated', { part: { id: `${id}_part`, messageID: `${id}_reply`, type: 'text', text: reply } });
    emit('message.part.updated', { part: { id: `${id}_step`, messageID: `${id}_reply`, type: 'step-finish', cost: 0.25, tokens: { input: 1, output: 1 } } });
  };

  await session.sendTurn('Have the logs read', callbacks, signal);
  await isFollowed.promise;
  report('msg_report_1', 'No logs there.');
  await isAsked.promise;
  expect(asked[0]?.now()).toEqual({ reason: { isHeld: true, causes: [{ kind: 'helper', result: 'failed', name: 'Read the logs' }] } });
  const own = session.showOwnTurn?.(callbacks, signal);
  emit('session.idle');
  expect(await own).toMatchObject({ content: 'No logs there.', cancelled: false, usage: { costUsd: 0.25 } });

  isAsked = Promise.withResolvers();
  report('msg_report_2', 'Now there are.');
  await isAsked.promise;
  seen = '';
  const typed = session.sendTurn('And now?', callbacks, signal);
  expect(prompts).toHaveLength(1);
  emit('session.idle');
  expect(await typed).toMatchObject({ content: 'Now there are.\n\nAnswer 2', usage: { costUsd: 0.75 } });
  expect(seen).toBe('Now there are.\n\nAnswer 2');
  expect(asked[1]?.now()).toBeUndefined();
  await session.stop();
});
