import { expect, test } from 'bun:test';
import { EventSink } from '@goodvibes/kernel';
import { PurchaseWindowManager } from '@goodvibes/mod-payments';
import { LINKED } from './channel-replies.ts';
import { digestOf } from './cluster-messages.ts';
import { PurchaseChats } from './purchase-chats.ts';

const PLACE = 'telegram:1:42';
/** A public test number, put together here. */
const CARD = ['4111', '1111', '1111', '1111'].join('');

interface Machine {
  readonly chats: PurchaseChats;
  readonly said: string[];
  /** Opens a purchase and gives back its id. */
  readonly buy: (summary: string) => string;
  readonly cancel: (windowId: string) => void;
  readonly stateOf: (windowId: string) => string | undefined;
  readonly close: () => void;
}

function machine(nodeId: string, other: () => Machine, hasChat: boolean): Machine {
  const sink = new EventSink(':memory:');
  const said: string[] = [];
  const windows = new PurchaseWindowManager(sink.db, undefined, undefined, undefined, {
    onTransition: () => {},
    onChanged: () => { chats.tell(); },
    onUnclearAnswer: () => {},
    onAnsweredByChannel: (_, text) => { said.push(text); },
  });
  const otherId = nodeId === 'laptop' ? 'desktop' : 'laptop';
  const chats = new PurchaseChats({
    sink,
    live: {
      daemonStopped: false,
      activePaymentsHandle: { windows, askedAgain: Promise.resolve(), chatForCode: () => undefined } as never,
      channelManager: { listening: () => (hasChat ? [{ id: 'phone', place: PLACE }] : []) } as never,
    },
    machines: () => ({
      nameOf: (id) => id,
      canReach: () => true,
      nodeIds: () => [otherId],
      tellPurchases: (_, about) => {
        other().chats.heard(nodeId, structuredClone(about));
        return true;
      },
      askAbout: async (_, about, text) => other().chats.answerTo(nodeId, { ...about, textId: 'text' }, text),
    }),
    replies: { tell: (_, text) => { said.push(text); }, sendTexts: () => {} },
    bringIn: async () => false,
  });
  return {
    chats,
    said,
    buy: (summary) => windows.openWindow({
      sessionId: 'chat', profileId: 'card', merchantName: 'Lamp shop', merchantDomain: 'shop.example.com', summary, totalMinor: 4200,
    }).id,
    cancel: (windowId) => { windows.cancelWindow(windowId); },
    stateOf: (windowId) => windows.getWindow(windowId)?.state,
    close: () => { sink.close(); },
  };
}

test('"confirm" in the only chat of two linked machines buys just the one purchase that was asked about there, and a card number goes nowhere', async () => {
  const laptop: Machine = machine('laptop', () => desktop, true);
  const desktop: Machine = machine('desktop', () => laptop, false);
  let id = 0;
  const write = (content: string, place = PLACE): Promise<boolean> => {
    id += 1;
    return laptop.chats.isAnswer({ place, id: String(id), sender: 'tg:42', content });
  };
  try {
    laptop.chats.tell();
    const channel = `${LINKED}${digestOf(PLACE)}`;
    expect(desktop.chats.linkedChats(undefined)).toEqual([channel]);

    const lamp = desktop.buy('Lamp');
    expect(await write('confirm')).toBe(false);
    desktop.chats.noteAsked(lamp, [channel]);
    expect(await write('confirm', 'telegram:1:43')).toBe(false);
    expect(await write(`take ${CARD}`)).toBe(true);
    expect(desktop.said.splice(0)).toEqual([expect.stringContaining('only taken in the app')]);
    expect(desktop.stateOf(lamp)).toBe('pending_approval');

    const chair = laptop.buy('Chair');
    expect(await write('confirm')).toBe(false);
    expect([...laptop.said.splice(0), ...desktop.said.splice(0)]).toEqual([expect.stringContaining('nothing was decided')]);
    expect(await write(`take ${CARD}`)).toBe(true);
    expect([desktop.stateOf(lamp), laptop.stateOf(chair)]).toEqual(['pending_approval', 'pending_approval']);

    laptop.cancel(chair);
    expect(await write('confirm')).toBe(true);
    expect([desktop.stateOf(lamp), laptop.stateOf(chair)]).toEqual(['approved', 'cancelled']);
  } finally {
    laptop.close();
    desktop.close();
  }
});
