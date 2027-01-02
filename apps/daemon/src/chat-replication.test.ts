import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'bun:test';
import { EventSink, SessionEngine } from '@goodvibes/kernel';
import { SharedChats, type SharedChatsPort } from './chat-replication.ts';
import { digestOf } from './cluster-messages.ts';
import { runDaemonMigrations } from './daemon-migrations.ts';

const PLACE = 'telegram:1:bot';
const SENDER = 'tg:42';

interface Machine {
  readonly sink: EventSink;
  readonly engine: SessionEngine;
  readonly chats: SharedChats;
  readonly sessionId: string;
  isOn: boolean;
}

/** What is gone from a chat must not come back from another machine: it can be a password the user took out again. */
describe('a chat that two machines have', () => {
  const dirs: string[] = [];
  const sinks: EventSink[] = [];
  afterEach(() => {
    for (const sink of sinks.splice(0)) sink.close();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function twoMachines(): { readonly laptop: Machine; readonly desktop: Machine } {
    const machines = new Map<string, Machine>();
    const make = (nodeId: string, other: string): Machine => {
      const dir = mkdtempSync(join(tmpdir(), `gv-chat-${nodeId}-`));
      dirs.push(dir);
      const sink = new EventSink(join(dir, 'state.db'));
      sinks.push(sink);
      runDaemonMigrations(sink);
      const engine = new SessionEngine(sink, undefined, { deferOutboxDrain: true });
      const project = engine.upsertProject({ name: 'Chats', path: dir });
      const { id: sessionId } = engine.createSession({ projectId: project.id, title: 'Chat', driverId: 'native' });
      sink.db.query('INSERT INTO channel_session_bindings (channel_id, session_id, created_at, sender_key) VALUES (?, ?, ?, ?)').run('bot', sessionId, 1, SENDER);
      const isLinked = (): boolean => machines.get(nodeId)?.isOn === true && machines.get(other)?.isOn === true;
      const chats = new SharedChats({
        sink,
        engine,
        exposure: { get: () => [], record: () => {} },
        policy: {},
        live: { channelManager: { listening: () => [{ id: 'bot', place: PLACE }] } },
        replies: { awaited: () => [], onAwaitedChanged: () => {} },
        goesOnAfterRestart: () => true,
        machines: () => ({
          nodeId,
          nodeIds: () => [other],
          othersWith: () => [other],
          placesOf: () => [digestOf(PLACE)],
          canReach: isLinked,
          tellMachine: (to: string, kind: string, about: unknown) => { machines.get(to)?.chats.receive(nodeId, kind, JSON.parse(JSON.stringify(about))); },
        }),
      } as unknown as SharedChatsPort);
      return { sink, engine, chats, sessionId, isOn: true };
    };
    const [laptop, desktop] = [make('laptop', 'desktop'), make('desktop', 'laptop')];
    machines.set('laptop', laptop);
    machines.set('desktop', desktop);
    for (const { chats } of [laptop, desktop]) chats.start();
    return { laptop, desktop };
  }

  const say = ({ sink, engine, sessionId }: Machine, text: string, how: Parameters<SessionEngine['sendMessage']>[2] = {}): string => {
    engine.sendMessage(sessionId, `[Channel bot from ${SENDER}]: ${text}`, how);
    const reply = sink.listMessages(sessionId).findLast(({ role }) => role === 'assistant');
    engine.settleTurnCompleted(sessionId, reply?.turnId ?? '', reply?.id ?? '', `to ${text}`);
    return reply?.id ?? '';
  };
  const meetAgain = (machine: Machine, { laptop, desktop }: { readonly laptop: Machine; readonly desktop: Machine }): void => {
    machine.isOn = true;
    laptop.chats.met('desktop');
    desktop.chats.met('laptop');
  };
  const knows = ({ sink }: Machine): string[] =>
    sink.db.query<{ text: string }, []>('SELECT text FROM daemon_shared_chats').all().map(({ text }) => text).sort();

  test('what was deleted or taken back is gone on the other one too, also when that was off', () => {
    for (const isOn of [true, false]) {
      const both = twoMachines();
      const { laptop, desktop } = both;
      const first = say(laptop, 'hello');
      say(laptop, 'the password');
      expect(knows(desktop)).toEqual(['hello', 'the password', 'to hello', 'to the password']);
      desktop.isOn = isOn;
      laptop.engine.takeBackTo(laptop.sessionId, first);
      if (!isOn) meetAgain(desktop, both);
      expect(knows(desktop)).toEqual(['hello', 'to hello']);

      desktop.isOn = isOn;
      laptop.engine.deleteSession(laptop.sessionId);
      if (!isOn) meetAgain(desktop, both);
      expect([knows(laptop), knows(desktop)]).toEqual([[], []]);
    }
  });

  test('of an edited message it has the version that the chat shows', () => {
    const both = twoMachines();
    const { laptop, desktop } = both;
    const first = say(laptop, 'hello');
    const old = say(laptop, 'old');
    const edited = say(laptop, 'new', { beginsBranch: { after: first } });
    expect(knows(desktop)).toEqual(['hello', 'new', 'to hello', 'to new']);
    laptop.sink.switchSessionBranch(laptop.sessionId, old);
    expect(knows(desktop)).toEqual(['hello', 'old', 'to hello', 'to old']);
    desktop.isOn = false;
    laptop.sink.switchSessionBranch(laptop.sessionId, edited);
    meetAgain(desktop, both);
    expect(knows(desktop)).toEqual(['hello', 'new', 'to hello', 'to new']);
  });
});
