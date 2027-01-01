import { afterEach, expect, test } from 'bun:test';
import { EventSink, SessionEngine } from '@goodvibes/kernel';
import type { ClusterService } from '@goodvibes/mod-cluster';
import { ChatsElsewhere, type MoreWork } from './remote-agent-chats.ts';
import type { ClusterBridgeDaemonPort } from './cluster-bridges.ts';
import { runDaemonMigrations } from './daemon-migrations.ts';

const open: { dispose: () => void }[] = [];
afterEach(() => {
  for (const { dispose } of open.splice(0)) dispose();
});

/** A chat here whose agent has done its first work on the machine "Server". */
function chatOfServer() {
  const sink = new EventSink(':memory:');
  runDaemonMigrations(sink);
  const engine = new SessionEngine(sink);
  open.push({ dispose: () => { engine.dispose(); sink.close(); } });
  const begunHere: string[] = [];
  engine.setTurnExecutor(async ({ prompt }) => { begunHere.push(prompt); });
  const now = { isReachable: false, isRemoved: false };
  const svc = {
    group: { nodeId: 'laptop', isMemberRevoked: (id: string) => id === 'server' && now.isRemoved, getStatus: () => ({ inGroup: true }) },
    isPeerReachableOnMesh: () => now.isReachable,
    coordinator: { listNodes: () => [{ id: 'server', label: 'Server' }] },
  } as unknown as ClusterService;
  const chats = new ChatsElsewhere(() => ({
    sink, engine, live: { daemonStopped: false }, dataDir: '/nowhere', programActivities: { showElsewhere: () => {} },
  }) as unknown as ClusterBridgeDaemonPort);
  engine.setTurnsElsewhere(chats);
  const begunThere: string[] = [];
  chats.connect({ svc, begin: ({ messages }: MoreWork) => { begunThere.push(...messages.map(({ content }) => content)); } });
  const project = engine.upsertProject({ name: 'Shed', path: '/work/shed' });
  const { id: sessionId } = engine.createSession({ projectId: project.id, title: 'Fence' });
  const at = Date.now();
  const about = { sessionId, driverId: 'native', deliveryState: 'sent', createdAt: at, updatedAt: at } as const;
  sink.commit(sink.asNewestMessage({ ...about, id: 'first', role: 'user', content: 'Build the fence' }));
  sink.commit(sink.asNewestMessage({ ...about, id: 'rmsg_cjob_1_0', turnId: 'turn 1', role: 'assistant', content: 'The fence stands' }));
  chats.note({
    jobId: 'cjob_1', sessionId, nodeId: 'server', name: 'Server', projectId: 'shed there', projectHere: project.id, isProjectHere: true,
    messageIds: ['first'], with: { driverId: 'native', permissionMode: 'yolo', autonomyLevel: 'yolo' },
  });
  return { sink, engine, chats, now, sessionId, begunHere, begunThere };
}

test('more for an agent that has worked on another machine waits until that one is back, and is never done in the folder here', () => {
  const { sink, engine, chats, now, sessionId, begunHere, begunThere } = chatOfServer();
  expect(engine.sendMessage(sessionId, 'Paint it').queued).toBe(true);
  expect(engine.sendMessage(sessionId, 'Then the gate').queued).toBe(true);
  expect(chats.lineOf(sessionId)).toBe('The next message goes to Server as soon as it can be reached');
  chats.look();
  expect([begunHere, begunThere]).toEqual([[], []]);
  now.isReachable = true;
  chats.look();
  expect([begunHere, begunThere]).toEqual([[], ['Paint it', 'Then the gate']]);
  expect(sink.listQueued(sessionId)).toEqual([]);
});

test('it goes on here once that machine is gone for good, or its chat is moved to another project', async () => {
  const removed = chatOfServer();
  removed.now.isRemoved = true;
  expect(removed.engine.sendMessage(removed.sessionId, 'Paint it').queued).toBe(false);

  const moved = chatOfServer();
  expect(moved.engine.sendMessage(moved.sessionId, 'Paint it').queued).toBe(true);
  moved.engine.moveSession(moved.sessionId, moved.engine.upsertProject({ name: 'Barn', path: '/work/barn' }).id);
  for (let i = 0; i < 50; i += 1) await Promise.resolve();
  for (const { begunHere, begunThere } of [removed, moved]) expect([begunHere, begunThere]).toEqual([['Paint it'], []]);
});
