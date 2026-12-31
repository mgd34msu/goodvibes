import { Database } from 'bun:sqlite';
import { afterAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ASSISTANT_CHAT_ID } from '@goodvibes/contracts';
import { EventSink, SessionEngine } from '@goodvibes/kernel';
import { AssistantStore } from '@goodvibes/mod-assistant';
import { assistantFolder } from '@goodvibes/sandbox';
import { AssistantChatCopy } from './assistant-chat-copy.ts';
import { ChannelReplies } from './channel-replies.ts';
import { runDaemonMigrations } from './daemon-migrations.ts';

const dir = mkdtempSync(join(tmpdir(), 'gv-assistant-copy-'));
const ends: (() => void)[] = [];
afterAll(() => {
  for (const end of ends) end();
  rmSync(dir, { recursive: true, force: true });
});

const nextMoment = (): void => {
  const now = Date.now();
  while (Date.now() === now) { /* Two messages of one moment stand in the order of their ids. */ }
};

/** What of the assistant there is on one of the user's machines, with a program that never answers by itself. */
function machine(name: string) {
  const dataDir = join(dir, name);
  mkdirSync(dataDir, { mode: 0o700 });
  const sink = new EventSink(join(dataDir, 'goodvibes.db'));
  runDaemonMigrations(sink);
  const engine = new SessionEngine(sink, undefined, { deferOutboxDrain: true });
  const own = { isHere: false };
  const store = new AssistantStore(sink.db, name);
  const daemon = {
    sink, engine, dataDir,
    exposure: { readAgain: () => {} },
    assistantMachines: { isChatHere: () => own.isHere, isSaidHere: () => own.isHere, isGoneOnWith: () => false },
    activeDriverSessions: new Map(),
    idleDriverSessions: { closeOf: async () => {}, conversations: { programIds: () => [], delete: () => {} } },
  } as unknown as ConstructorParameters<typeof AssistantChatCopy>[0];
  const openChat = (): void => {
    const { id: projectId } = engine.upsertProject({ id: 'assistant', assistant: true, name: 'Ada', path: assistantFolder(dataDir) });
    engine.createSession({ id: ASSISTANT_CHAT_ID, projectId, title: 'Ada', assistant: true, driverId: 'claude-code' });
  };
  const copy = new AssistantChatCopy(daemon, store, openChat);
  ends.push(() => {
    copy.dispose();
    engine.dispose();
    sink.close();
  });
  const messages = () => sink.listMessages(ASSISTANT_CHAT_ID);
  return {
    own, sink, engine, copy, openChat, messages,
    folder: assistantFolder(dataDir),
    send: (text: string): void => {
      nextMoment();
      engine.sendMessage(ASSISTANT_CHAT_ID, text);
    },
    /** A piece of the reply that is being written. */
    write: (text: string): void => {
      const { id, turnId } = messages().at(-1)!;
      sink.commit([{ sessionId: ASSISTANT_CHAT_ID, event: { type: 'turn.delta', sessionId: ASSISTANT_CHAT_ID, turnId: turnId!, assistantMessageId: id, delta: text, offset: messages().at(-1)!.content.length } }]);
    },
    finish: (text: string): void => {
      const { id, turnId } = messages().at(-1)!;
      engine.settleTurnCompleted(ASSISTANT_CHAT_ID, turnId!, id, text);
    },
    said: () => messages().map(({ role, content, deliveryState }) => (role === 'user' ? content : `> ${content}${deliveryState === 'sent' ? '' : ` (${deliveryState})`}`)),
  };
}
type Machine = ReturnType<typeof machine>;

/** Each gets what the other has and it hasn't, in small parts, as over the link between two machines. */
function linkOf(one: Machine, other: Machine): () => void {
  const cursors: (string | undefined)[] = [undefined, undefined];
  return () => {
    for (let hasMore = true; hasMore;) {
      hasMore = [[one, other], [other, one]].map(([from, to], at) => {
        const { changes, cursor } = from!.copy.changesSince(cursors[at], 500);
        cursors[at] = cursor;
        to!.copy.take(changes);
        return changes.length > 0;
      }).includes(true);
    }
  };
}

test('what the assistant wrote on two machines that could not see each other is one chat afterwards, with each message once and in the order of time', () => {
  const [laptop, desktop] = [machine('laptop'), machine('desktop')];
  const exchange = linkOf(laptop, desktop);
  laptop.own.isHere = true;
  laptop.openChat();
  laptop.send('first');
  laptop.finish(`It is in ${laptop.folder}/notes.md`);
  exchange();
  expect(desktop.said()).toEqual(['first', `> It is in ${desktop.folder}/notes.md`]);

  // Both have it now, and what either writes comes in turn.
  desktop.own.isHere = true;
  for (const n of [1, 2]) {
    for (const [name, on] of [['laptop', laptop], ['desktop', desktop]] as const) {
      on.send(`${n} on the ${name}`);
      nextMoment();
      on.finish(`answer ${n} of the ${name}`);
    }
  }
  exchange();
  desktop.own.isHere = false;
  exchange();
  const both = [1, 2].flatMap((n) => ['laptop', 'desktop'].flatMap((name) => [`${n} on the ${name}`, `> answer ${n} of the ${name}`]));
  expect(laptop.said().slice(2)).toEqual(both);
  expect(desktop.said().slice(2)).toEqual(both);

  // In the same millisecond, and each machine has its own ones first. "0" follows "b".
  const at = Date.now() + 1000;
  for (const [id, on, parentId] of [['b', laptop, undefined], ['0', laptop, 'b'], ['a', desktop, undefined]] as const) {
    on.sink.commit([{ sessionId: ASSISTANT_CHAT_ID, event: { type: 'message.upserted', message: { id, sessionId: ASSISTANT_CHAT_ID, ...(parentId ? { parentId } : {}), role: 'user', content: id, deliveryState: 'sent', createdAt: at, updatedAt: at } } }]);
    on.sink.db.query('UPDATE messages SET created_at = ? WHERE id = ?').run(at, id);
  }
  exchange();
  expect(laptop.said().slice(2)).toEqual([...both, 'a', 'b', '0']);
  expect(desktop.said().slice(2)).toEqual([...both, 'a', 'b', '0']);
});

test('a reply shows on the other machine while it grows, and what its own machine wrote after all counts more than that it was cut off', () => {
  const [laptop, desktop] = [machine('laptop-2'), machine('desktop-2')];
  const exchange = linkOf(laptop, desktop);
  laptop.own.isHere = true;
  laptop.openChat();
  laptop.send('Tell me a story');
  laptop.write('Once upon');
  exchange();
  laptop.write(' a time');
  exchange();
  expect(desktop.said()).toEqual(['Tell me a story', '> Once upon a time (streaming)']);

  // The Desktop takes it over, while the Laptop only can't be reached.
  desktop.own.isHere = true;
  desktop.sink.endWorkOfElsewhere(ASSISTANT_CHAT_ID);
  desktop.copy.look({ isLeft: true, isAnew: true });
  expect(desktop.said().at(-1)).toBe('> Once upon a time (cancelled)');
  laptop.finish('Once upon a time there was a fox.');
  exchange();
  expect(desktop.said()).toEqual(['Tell me a story', '> Once upon a time there was a fox.']);
  expect(laptop.said()).toEqual(desktop.said());
});

test('a finished reply that has not gone to its chat channel yet is sent once, by the machine that takes the assistant over', async () => {
  const said: string[] = [];
  const [laptop, desktop] = ['laptop-4', 'desktop-4'].map((name) => {
    const on = machine(name);
    const replies = new ChannelReplies(on.engine, on.sink, { daemonStopped: false, channelManager: null, clusterService: null }, {
      sendChannelMessage: async (channelId, { text }) => {
        said.push(`${name}: ${String(text)}`);
        return { pluginId: 'p', id: channelId, surface: 'p', result: undefined };
      },
    }, () => false, () => [], () => !on.own.isHere);
    on.copy.onTexts = () => replies.sendWaiting();
    return { ...on, replies };
  }) as [Machine & { readonly replies: ChannelReplies }, Machine & { readonly replies: ChannelReplies }];
  const exchange = linkOf(laptop, desktop);
  laptop.own.isHere = true;
  laptop.openChat();
  // The Laptop goes off before it has sent anything.
  for (const n of [1, 2]) {
    laptop.replies.answerIn(ASSISTANT_CHAT_ID, { channelId: 'plugin:p:c', sender: 'me' }, () => laptop.send(`Question ${n}`));
    laptop.finish(`Answer ${n}`);
  }
  exchange();
  desktop.replies.start();
  await desktop.replies.allSent();
  expect(said).toEqual([]);

  laptop.own.isHere = false;
  desktop.own.isHere = true;
  desktop.replies.takeOver(ASSISTANT_CHAT_ID);
  await desktop.replies.allSent();
  expect(said).toEqual(['desktop-4: Answer 1', 'desktop-4: Answer 2']);

  // Back again, the Laptop hears of that before it has the assistant once more.
  exchange();
  desktop.own.isHere = false;
  laptop.own.isHere = true;
  laptop.replies.start();
  await laptop.replies.allSent();
  expect(said).toHaveLength(2);
});

test('a machine goes on when another one vanishes in the middle of the copy, also after another thread has written', () => {
  const laptop = machine('laptop-3');
  laptop.own.isHere = true;
  laptop.openChat();
  laptop.send('first');
  laptop.finish('one');
  expect(laptop.copy.changesSince(undefined, 1).isAll).toBe(false);
  const other = new Database(join(laptop.folder, '../goodvibes.db'));
  other.exec('PRAGMA user_version = 7');
  other.close();
  laptop.send('second');
  laptop.finish('two');
  expect(laptop.said()).toEqual(['first', '> one', 'second', '> two']);
});
