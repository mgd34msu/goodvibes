import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import type { Happened } from '@goodvibes/contracts';
import { Assistant, type AssistantHost, type LookState } from './assistant.ts';
import { AssistantStore } from './store.ts';

const HOUR_MS = 60 * 60_000;
const isDone = (title: string): Happened => ({ source: 'agent', title, text: `"${title}" is done` });

/** The service around the assistant, which can end in the middle of something and start again. No decision model is set. */
function service() {
  const db = new Database(':memory:');
  const messages = new Map<string, string>();
  const looks: { id: string; titles: string[]; state: LookState }[] = [];
  const now = { is: Date.UTC(2027, 0, 1, 12), isBusy: false, endsWith: undefined as 'before' | 'after' | undefined };
  let assistant: Assistant;
  const put = (id: string, text: string): void => {
    const { endsWith } = now;
    now.endsWith = undefined;
    if (endsWith !== 'before') messages.set(id, text);
    if (!endsWith) return;
    assistant.dispose();
    throw new Error('GoodVibes has ended');
  };
  const host = {
    machines: {
      isHere: () => true,
      isSure: () => true,
      isSaidHere: () => true,
      isUpToDate: () => true,
      onMove: () => () => {},
      where: () => undefined,
      projects: async () => [],
      cutOffFrom: () => undefined,
      chosenHere: () => ({}),
      keepChosen: <T>(wanted: T) => wanted,
    },
    folder: '/home/me/assistant',
    timeZone: () => 'UTC',
    judgmentPort: () => undefined,
    openChat: () => ({ sessionId: 'assistant', projectId: 'assistant' }),
    isThere: () => true,
    hasMessage: (id) => messages.has(id),
    isWriting: () => now.isBusy,
    write: (_chat, { id, text }) => put(id, text),
    tell: async (_chat, { id, happened }) => {
      if (!now.isBusy) put(id, happened.text);
      return !now.isBusy;
    },
    sayOutside: () => {},
    beginWaiting: () => {},
    agentAway: () => undefined,
    hasAgent: () => true,
    look: async (_chat, { id, prompt }) => { looks.push({ id, titles: [...prompt.matchAll(/^## \d+\. (.*)$/gm)].map(([, title = '']) => title), state: 'works' }); },
    stateOf: (id) => looks.find((look) => look.id === id)?.state ?? 'gone',
    leftSince: () => [],
    forget: () => {},
    lastWritten: () => [],
    lastShown: () => undefined,
    answeredAt: () => 0,
    unreadSince: () => 0,
    atWork: () => [],
    storeWhenPossible: (store: () => void) => store(),
    changed: () => {},
  } as Pick<AssistantHost, 'write' | 'tell' | 'look' | 'hasMessage' | 'stateOf' | 'leftSince'> as AssistantHost;
  const start = (): Assistant => {
    assistant = new Assistant(new AssistantStore(db, 'laptop'), host, () => now.is);
    assistant.begin();
    return assistant;
  };
  const settled = async (): Promise<void> => {
    for (let i = 0; i < 100; i += 1) await Promise.resolve();
  };
  return { now, looks, start, settled, said: () => [...messages.values()] };
}

test('the end of an agent is told once, also when GoodVibes ends right before or after it', async () => {
  const { now, start, settled, said } = service();
  let assistant = start();
  assistant.start({ briefingTime: null });
  for (const endsWith of ['before', 'after'] as const) {
    now.endsWith = endsWith;
    assistant.happened(`agent:${endsWith}`, 'It is done.', isDone(endsWith));
    await settled();
    assistant = start();
    // The agent is looked at again after the start.
    assistant.happened(`agent:${endsWith}`, 'It is done.', isDone(endsWith));
    await settled();
  }
  expect(said()).toEqual(['"before" is done', '"after" is done']);

  // Two that end during a reply that takes nothing in are told of after it, together.
  now.isBusy = true;
  assistant.happened('agent:3', 'It is done.', isDone('third'));
  assistant.happened('agent:4', 'It is done.', isDone('fourth'));
  await settled();
  expect(said()).toHaveLength(2);
  now.isBusy = false;
  assistant.goOn();
  await settled();
  expect(said().slice(2)).toEqual(['"third" is done · "fourth" is done']);
  assistant.dispose();
});

test('no new mail is lost when a look at it fails or GoodVibes ends during it, and what it wrote comes once', async () => {
  const { now, looks, start, settled, said } = service();
  let assistant = start();
  assistant.start({ briefingTime: null });
  const titles = ['Invoice', 'Hosting ends', 'Greetings'];
  const mails = titles.map((title) => ({ source: 'mail' as const, key: title, title, text: title, at: now.is }));
  assistant.arrived(mails);
  await settled();
  expect(looks.map((look) => look.titles)).toEqual([titles]);

  looks[0]!.state = 'failed';
  assistant.goOn();
  await settled();
  // One of them may be the reason.
  expect(looks.map((look) => look.titles).slice(1)).toEqual([titles.slice(0, 2)]);

  // It writes of one, and GoodVibes ends with that. The look didn't go on after the start.
  now.endsWith = 'after';
  assistant.say(looks[1]!.id, { text: 'The hosting ends in January.', items: [], isUrgent: false });
  await settled();
  looks[1]!.state = 'failed';
  assistant = start();
  // The mails are fetched once more.
  assistant.arrived(mails);
  for (let n = 2; n < 8 && looks.length < 6; n += 1) {
    now.is += HOUR_MS;
    assistant.goOn();
    await settled();
    looks.at(-1)!.state = 'done';
    assistant.goOn();
    await settled();
  }
  expect(looks.filter(({ state }) => state === 'done').flatMap((look) => look.titles).toSorted()).toEqual(titles.toSorted());
  expect(said()).toEqual(['The hosting ends in January.']);
  assistant.dispose();
});
