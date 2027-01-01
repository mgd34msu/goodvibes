import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DriverBackgroundWork } from '@goodvibes/driver-core';
import { EventSink, SessionEngine } from '@goodvibes/kernel';
import { CutOffWork } from './interrupted-work-resume.ts';
import { runDaemonMigrations } from './daemon-migrations.ts';
import { DriverConversations } from './driver-reopen.ts';

const dir = mkdtempSync(join(tmpdir(), 'gv-cut-off-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const HELPER: DriverBackgroundWork = { id: 'a1', kind: 'subagent', label: 'Look through the tests' };
const SERVER: DriverBackgroundWork = { id: 'b1', kind: 'shell', label: 'npm run dev' };

/** One life of the daemon: what it takes up again when it starts. */
function boot(
  name: string,
  whileUp: (sink: EventSink, engine: SessionEngine, conversations: DriverConversations) => void,
  chats?: ConstructorParameters<typeof CutOffWork>[5],
): readonly string[] {
  const sink = new EventSink(join(dir, name));
  runDaemonMigrations(sink);
  const { cutOffTurns } = sink.recoverInterruptedWork();
  const engine = new SessionEngine(sink, undefined, { deferOutboxDrain: true });
  const conversations = new DriverConversations(sink);
  const before = new Set(sink.listSessions().flatMap(({ id }) => sink.listMessages(id).map((message) => message.id)));
  new CutOffWork(engine, sink, conversations, () => true, undefined, chats).continueAfterStart(cutOffTurns);
  const prompts = sink.listSessions().flatMap(({ id }) =>
    sink.listMessages(id).filter((message) => message.role === 'user' && !before.has(message.id)).map((message) => message.content.split('.')[0]!),
  );
  whileUp(sink, engine, conversations);
  engine.dispose();
  sink.close();
  return prompts;
}

/** A turn a program is working on when the daemon ends. */
function leaveRunning(
  sink: EventSink,
  engine: SessionEngine,
  conversations: DriverConversations,
  options: { readonly driverId?: 'claude-code' | 'native'; readonly isAgent?: boolean; readonly text?: string } = {},
): string {
  const project = engine.upsertProject({ name: 'p', path: dir });
  const parent = options.isAgent ? engine.createSession({ projectId: project.id, title: 'Parent', driverId: 'claude-code' }).id : undefined;
  const session = engine.createSession({
    projectId: project.id,
    title: 'Work',
    driverId: options.driverId ?? 'claude-code',
    ...(parent ? { parentSessionId: parent, agent: true } : {}),
  });
  engine.sendMessage(session.id, options.text ?? 'Fix the tests');
  programHasIt(sink, conversations, session.id, sink.listMessages(session.id).at(-1)!.id);
  return session.id;
}

/** A question the user has not answered. Gives the turn that waits for it. */
function ask(sink: EventSink, sessionId: string): string {
  const turnId = sink.getSession(sessionId)!.activeTurnId!;
  sink.commit([{
    event: {
      type: 'approval.requested',
      approval: {
        id: `q_${sessionId}`, sessionId, turnId, callId: 'c1', toolName: 'AskUserQuestion',
        riskClass: 'read', summary: 'Which one?', status: 'pending', createdAt: Date.now(),
      },
    },
    sessionId,
  }]);
  return turnId;
}

function programHasIt(
  sink: EventSink,
  conversations: DriverConversations,
  sessionId: string,
  lastMessageId: string,
  backgroundWork: readonly DriverBackgroundWork[] = [],
  isWorkStopped = false,
): void {
  sink.claimPendingOutbox(10);
  conversations.set(sessionId, 'claude-code', {
    cwd: dir, isNonOwner: false, isWorkStopped, instructionsHash: '',
    resume: { sessionId: 'c1', turns: [], backgroundWork }, lastMessageId,
  }, undefined);
}

test('A cut-off reply goes on, but not one that waited for an answer, was turned off, or belongs to an agent or a command', () => {
  for (const driverId of ['claude-code', 'native'] as const) {
    boot(`${driverId}.db`, (sink, engine, conversations) => { leaveRunning(sink, engine, conversations, { driverId }); });
    // It ends again while it starts, before it has gone on with anything.
    const starting = new EventSink(join(dir, `${driverId}.db`));
    starting.recoverInterruptedWork();
    starting.close();
    expect(boot(`${driverId}.db`, () => {})).toEqual(['GoodVibes was restarted while you were replying']);
  }

  boot('b.db', (sink, engine, conversations) => {
    leaveRunning(sink, engine, conversations, { isAgent: true });
    leaveRunning(sink, engine, conversations, { text: '/compact' });
    ask(sink, leaveRunning(sink, engine, conversations));
  });
  expect(boot('b.db', () => {})).toEqual([]);

  // Who writes beside the question gets an answer.
  boot('written.db', (sink, engine, conversations) => {
    const sessionId = leaveRunning(sink, engine, conversations);
    const turnId = ask(sink, sessionId);
    const at = Date.now();
    sink.commit(sink.asNewestMessage({
      id: 'beside', sessionId, turnId, role: 'user', content: 'What is it about?', driverId: 'claude-code', deliveryState: 'sent', createdAt: at, updatedAt: at,
    }));
  });
  expect(boot('written.db', () => {})).toEqual(['GoodVibes was restarted while you were replying']);

  boot('c.db', (sink, engine, conversations) => {
    leaveRunning(sink, engine, conversations);
    sink.setSetting('drivers.continueAfterRestart', false);
  });
  expect(boot('c.db', () => {})).toEqual([]);
});

test('A chat that waits for a cut-off reply of the own agent gets it, or hears that it does not go on', () => {
  for (const [name, isOn, expected] of [['chat.db', true, [1, 0]], ['chat-off.db', false, [0, 1]]] as const) {
    boot(name, (sink, engine, conversations) => {
      leaveRunning(sink, engine, conversations, { driverId: 'native' });
      sink.setSetting('drivers.continueAfterRestart', isOn);
    });
    const told: string[] = [];
    const prompts = boot(name, () => {}, {
      goOn: (_sessionId, _cutOff, send) => send(),
      tellCutOff: (sessionId) => { told.push(sessionId); },
      tellWorkEnded: () => {},
    });
    expect([prompts.length, told.length]).toEqual([...expected]);
  }
});

test('A reply that crashes the daemon each time is taken up three times; one that was stopped with it always', () => {
  const again = (stopped: boolean) => (sink: EventSink, _engine: SessionEngine, conversations: DriverConversations): void => {
    const session = sink.listSessions()[0]!;
    if (!session.activeTurnId) return;
    programHasIt(sink, conversations, session.id, sink.listMessages(session.id).at(-1)!.id);
    if (stopped) sink.markTurnsStopped();
  };
  for (const [name, stopped, expected] of [['crash.db', false, [1, 1, 1, 0]], ['stop.db', true, [1, 1, 1, 1]]] as const) {
    boot(name, (sink, engine, conversations) => {
      leaveRunning(sink, engine, conversations);
      if (stopped) sink.markTurnsStopped();
    });
    expect(expected.map(() => boot(name, again(stopped)).length)).toEqual([...expected]);
  }
});

test('A reply that had not begun when GoodVibes ended waits until its chat is free, and never begins when another machine has gone on with it', async () => {
  for (const [name, isTaken] of [['waits.db', false], ['taken.db', true]] as const) {
    let sessionId = '';
    boot(name, (_sink, engine) => {
      const project = engine.upsertProject({ name: 'p', path: dir });
      sessionId = engine.createSession({ projectId: project.id, title: 'Work', driverId: 'native' }).id;
      engine.sendMessage(sessionId, 'Send the mail');
    });
    const sink = new EventSink(join(dir, name));
    sink.recoverInterruptedWork();
    const began: string[] = [];
    const { promise: hasBegun, resolve: begin } = Promise.withResolvers<void>();
    const engine = new SessionEngine(sink, undefined, { deferOutboxDrain: true });
    engine.setTurnExecutor(async ({ prompt }) => {
      began.push(prompt);
      begin();
    });
    const { promise: isClear, resolve: clear } = Promise.withResolvers<void>();
    const isOver = engine.whileNoTurnBegins(sessionId, () => isClear, () => {});
    await engine.startOutboxDrain();
    expect(began).toEqual([]);
    if (isTaken) sink.endWorkOfElsewhere(sessionId);
    clear();
    await isOver;
    if (!isTaken) await hasBegun;
    expect(began).toEqual(isTaken ? [] : ['Send the mail']);
    engine.dispose();
    sink.close();
  }
});

test('Work that was left in the background is taken up only when the program waits for its result and the user has not stopped it', () => {
  for (const [name, work, isStopped, expected] of [
    ['helper.db', HELPER, false, 1], ['server.db', SERVER, false, 0], ['stopped.db', HELPER, true, 0],
  ] as const) {
    boot(name, (sink, engine, conversations) => {
      const sessionId = leaveRunning(sink, engine, conversations);
      const { activeTurnId } = sink.getSession(sessionId)!;
      const { id } = sink.listMessages(sessionId).at(-1)!;
      sink.commit([{ event: { type: 'turn.completed', sessionId, turnId: activeTurnId!, assistantMessageId: id, content: 'Started.' }, sessionId }]);
      programHasIt(sink, conversations, sessionId, id, [work], isStopped);
    });
    expect(boot(name, () => {})).toHaveLength(expected);
  }
});
