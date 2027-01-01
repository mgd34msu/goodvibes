import { describe, expect, test } from 'bun:test';
import type { DriverOwnTurn, DriverSession, DriverTurnCallbacks } from '@goodvibes/driver-core';
import { OpenCodeHelperSessions } from './helper-sessions.ts';
import { OpenCodeChoices } from './model-options.ts';
import { openCodeV2Session } from './v2.ts';

/** The server's side of one conversation: `requests` it got, the events it sends, and what is active. */
function openStandIn(answers: {
  readonly active: () => boolean;
  readonly interrupt?: (signal: AbortSignal) => Promise<Response>;
  readonly onOwnTurn?: (turn: DriverOwnTurn) => void;
}) {
  const requests: string[] = [];
  const stops: Array<boolean | undefined> = [];
  const prompted = Promise.withResolvers<void>();
  const exited = new AbortController();
  let events!: ReadableStreamDefaultController<string>;
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const { pathname } = new URL(String(input));
    if (pathname === '/api/event') {
      const stream = new ReadableStream<string>({ start(controller) { events = controller; } });
      return new Response(stream.pipeThrough(new TextEncoderStream()), { headers: { 'content-type': 'text/event-stream' } });
    }
    requests.push(`${init?.method} ${pathname}`);
    if (pathname === '/api/session/active') return Response.json({ data: answers.active() ? { ses_own: {} } : {} });
    if (pathname.endsWith('/prompt')) {
      prompted.resolve();
      return Response.json({ data: { id: 'msg_own' } });
    }
    if (pathname.endsWith('/interrupt') && answers.interrupt && init?.signal) return answers.interrupt(init.signal);
    return new Response(null, { status: 204 });
  };
  const session: DriverSession = openCodeV2Session({
    server: { baseClean: 'http://127.0.0.1:41902', headers: {}, fetchImpl },
    isShared: true,
    sessionOpts: { sessionId: 'gv_1', cwd: '/tmp/ws', ...(answers.onOwnTurn ? { onOwnTurn: answers.onOwnTurn } : {}) },
    remoteSessionId: 'ses_own',
    reopened: false,
    choices: new OpenCodeChoices({}, { models: async () => [], agents: async () => [], defaultModel: async () => undefined }),
    commands: () => [],
    loadCommands: async () => [],
    hasServerExited: () => exited.signal.aborted,
    serverExited: exited.signal,
    assertServerAlive: () => {},
    stopServer: async (isForced) => {
      stops.push(isForced);
      exited.abort();
    },
    moveTo: async () => {},
    beforeTurn: async () => {},
    stopCalls: () => {},
    systemAppend: '',
    handoffPrefix: '',
    startedAnew: false,
    helpers: new OpenCodeHelperSessions(() => 'ses_own', async () => undefined),
    askUser: async () => undefined,
    openCards: () => [],
    closeCard: () => {},
    answerPermission: async () => {},
  });
  const emit = (type: string, data: Record<string, unknown> = {}): void => {
    events.enqueue(`data: ${JSON.stringify({ type, data: { sessionID: 'ses_own', ...data } })}\n\n`);
  };
  return { session, requests, stops, emit, prompted: prompted.promise };
}

const quietCallbacks: DriverTurnCallbacks = {
  onDelta: () => {},
  onToolCall: () => {},
  onToolResult: () => {},
  onApproval: async () => false,
};
const text = (kind: 'delta' | 'text', value: string) => ({ assistantMessageID: 'msg_reply', ordinal: 0, [kind]: value });

describe('a turn with OpenCode 2', () => {
  test('takes the end of the work that had its message, not of work that was going on before', async () => {
    const { session, emit, prompted } = openStandIn({ active: () => true });
    const turn = session.sendTurn('hello', quietCallbacks, new AbortController().signal);
    await prompted;
    emit('session.text.delta', { ...text('delta', 'about an earlier command'), assistantMessageID: 'msg_before' });
    emit('session.execution.succeeded');
    emit('session.execution.started');
    emit('session.inbox.delivered', { inboxID: 'msg_own' });
    emit('session.text.delta', text('delta', 'Good '));
    emit('session.text.ended', text('text', 'Good morning'));
    emit('session.step.ended', { cost: 0.5, tokens: { input: 7, output: 2 } });
    emit('session.execution.succeeded');
    const { content, cancelled, usage } = await turn;
    expect({ content, cancelled, cost: usage?.costUsd }).toEqual({ content: 'Good morning', cancelled: false, cost: 0.5 });
  });

  test('that is stopped settles once OpenCode is idle, and takes a message it had not read back', async () => {
    let checksUntilIdle = 0;
    const { session, requests, stops, prompted } = openStandIn({ active: () => checksUntilIdle-- > 0 });
    let refused = 0;
    const turn = session.sendTurn('hello', { ...quietCallbacks, onPromptRefused: () => { refused += 1; } }, new AbortController().signal);
    await prompted;
    checksUntilIdle = 2;
    await session.interrupt();
    expect((await turn).cancelled).toBe(true);
    expect(checksUntilIdle).toBe(-1);
    expect(requests).toContain('DELETE /api/session/ses_own/inbox/msg_own');
    expect({ refused, stops, isAlive: session.isAlive?.() }).toEqual({ refused: 1, stops: [], isAlive: true });
  });

  test('that OpenCode began by itself is shown with what it wrote before anybody looked', async () => {
    const asked = Promise.withResolvers<DriverOwnTurn>();
    const { session, requests, emit, prompted } = openStandIn({ active: () => false, onOwnTurn: asked.resolve });
    const typed = session.sendTurn('hello', quietCallbacks, new AbortController().signal);
    await prompted;
    emit('session.execution.started');
    emit('session.inbox.delivered', { inboxID: 'msg_own' });
    emit('shell.created', { info: { id: 'sh_1', command: 'bun run build', metadata: { sessionID: 'ses_own' } } });
    emit('session.execution.succeeded');
    await typed;
    const before = [...requests];
    emit('shell.exited', { id: 'sh_1', exit: 2 });
    emit('session.inbox.enqueued', { inboxID: 'msg_report', item: { type: 'synthetic' } });
    emit('session.execution.started');
    emit('session.inbox.delivered', { inboxID: 'msg_report' });
    emit('session.text.delta', text('delta', 'The build '));
    expect((await asked.promise).now()?.reason).toEqual({
      isHeld: true,
      causes: [{ kind: 'command', result: 'failed', exitCode: 2, name: 'bun run build' }],
    });
    const own = session.showOwnTurn?.(quietCallbacks, new AbortController().signal);
    emit('session.text.ended', text('text', 'The build failed.'));
    emit('session.step.ended', { cost: 0.25, tokens: { input: 1, output: 1 } });
    emit('session.execution.succeeded');
    expect(await own).toMatchObject({ content: 'The build failed.', cancelled: false, usage: { costUsd: 0.25 } });
    expect(requests).toEqual(before);
  });

  test('ends with the server when Stop is pressed again', async () => {
    const asked = Promise.withResolvers<void>();
    const { session, stops, prompted } = openStandIn({
      active: () => true,
      interrupt: (signal) => new Promise((_resolve, reject) => {
        asked.resolve();
        signal.addEventListener('abort', () => { reject(signal.reason); }, { once: true });
      }),
    });
    const turn = session.sendTurn('hello', quietCallbacks, new AbortController().signal);
    await prompted;
    const first = session.interrupt();
    await asked.promise;
    await session.interrupt({ isForced: true });
    await first;
    expect((await turn).cancelled).toBe(true);
    expect(stops[0]).toBe(true);
    expect(session.isAlive?.()).toBe(false);
  });
});
