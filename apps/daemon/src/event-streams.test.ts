import { describe, expect, test } from 'bun:test';
import type { EventEnvelope, MessageRecord, SessionDetailSnapshot } from '@goodvibes/contracts';
import { ClientLiveDeltaTracker, EventFeed } from '@goodvibes/kernel';
import { EventStreams } from './event-streams.ts';
import { TextsOnce } from './text-delta-dedup.ts';

const of = { sessionId: 's', turnId: 't', assistantMessageId: 'reply' };
const piece = (seq: number, offset: number, delta: string): EventEnvelope =>
  ({ seq, eventId: `e${seq}`, ts: seq, sessionId: 's', event: { type: 'turn.delta', ...of, offset, delta } });
const text = Array.from({ length: 30_000 }, (_, i) => `${i} `).join('');
const reply = (content: string, deliveryState: MessageRecord['deliveryState']): MessageRecord =>
  ({ id: 'reply', sessionId: 's', turnId: 't', role: 'assistant', content, deliveryState, createdAt: 1, updatedAt: 1 });
/** A chat as it is after the event 2. The rest of it says nothing here. */
const detail = { cursor: 2, session: { id: 's' }, messages: [reply(text, 'streaming')] } as unknown as SessionDetailSnapshot;

/** An app that reads one event after the other, with what it gets. `whenRead` is called before it reads on. */
async function reads(whenRead: (tracker: ClientLiveDeltaTracker, read: number) => void): Promise<readonly EventEnvelope[]> {
  const tracker = new ClientLiveDeltaTracker();
  const got: EventEnvelope[] = [];
  let isFree = true;
  const log = [piece(1, 0, text.slice(0, 10)), piece(2, 10, text.slice(10)), piece(3, text.length, 'More.')];
  const feed = new EventFeed({
    getCurrentSeq: () => 3,
    readEventsSinceAsync: async (after) => ({ events: log.filter(({ seq }) => seq > after), gap: false, upTo: 3 }),
  } as ConstructorParameters<typeof EventFeed>[0], {
    hasRoom: () => isFree,
    give: (envelope) => {
      const { sent, isLast } = tracker.partInPlaceOf(envelope);
      if (sent) got.push(sent);
      tracker.given(isLast ? envelope : sent!);
      isFree = false;
      return isLast;
    },
    giveState: async () => 0,
  }, 0.5);
  for (let before = -1; got.length > before;) {
    before = got.length;
    whenRead(tracker, before);
    isFree = true;
    await feed.readOn();
  }
  return got;
}
const textIn = (events: readonly EventEnvelope[]): string => events.map(({ event }) => (event.type === 'turn.delta' ? event.delta : '')).join('');

describe('the text of a running reply', () => {
  test('goes to a slow app in parts, none of them twice and none after the app has loaded the chat', async () => {
    const whole = await reads(() => {});
    expect(textIn(whole) === `${text}More.`).toBe(true);
    expect(whole.length).toBeGreaterThan(5);

    const loaded = await reads((tracker, read) => { if (read === 2) tracker.loads('s', detail.cursor); });
    expect(textIn(loaded.slice(2))).toBe('More.');
    expect(loaded.slice(2).map(({ seq, event }) => [seq, event.type])).toEqual([[2, 'turn.delta_ack'], [3, 'turn.delta']]);
  });

  test('is left out of what ends it for the app that got it with the chat, and for no other', () => {
    const streams = new EventStreams();
    const owner = { kind: 'owner' } as Parameters<EventStreams['add']>[0];
    const [mine, others] = [new TextsOnce(), new TextsOnce()];
    streams.add(owner, 'mine', { loads: (loaded) => mine.loads(loaded), tell: () => {} });
    streams.add(owner, 'others', { loads: (loaded) => others.loads(loaded), tell: () => {} });
    streams.loads(owner, 'mine', detail);
    const end: EventEnvelope = { seq: 3, eventId: 'end', ts: 3, sessionId: 's', event: { type: 'message.upserted', message: reply(text, 'sent') } };
    expect(mine.inPlaceOf(end)).toMatchObject({ event: { message: { content: '' } }, textsLeftOut: { content: { length: text.length } } });
    expect(others.inPlaceOf(end)).toBe(end);
  });
});
