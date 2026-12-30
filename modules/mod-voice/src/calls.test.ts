import { describe, expect, test } from 'bun:test';
import type { BeginCall, CallNews, SessionEvent } from '@goodvibes/contracts';
import { SpokenCalls, type CallServices, type SentThought } from './calls.ts';

const SESSION = 'session-1';
const TURN = 'turn-1';

/** A call in a chat, with an agent that says what the test wants, and services that know every sentence. */
function onCall(more: Partial<CallServices> = {}) {
  const sent: { readonly text: string; readonly goesOn?: SentThought | undefined }[] = [];
  let tell: (event: SessionEvent) => void = () => {};
  const calls = new SpokenCalls({
    writeDown: async () => 'Call me tomorrow.',
    readAloud: async ({ text }) => ({ mimeType: 'audio/wav', audioBase64: btoa(text) }),
    voiceOf: () => ({}),
    languageOf: () => 'en',
    isAhead: () => false,
    keep: () => {},
    device: () => 'phone',
    chats: {
      send: async (_, text, goesOn) => {
        sent.push({ text, goesOn });
        return { isTakenIn: false, messageId: `message-${sent.length}`, text: goesOn ? `${goesOn.text} ${text}` : text };
      },
      canGoOn: () => true,
      beginAhead: () => {},
      dropAhead: () => {},
      follow: (_, onEvent) => {
        tell = onEvent;
        return () => {};
      },
      ownVoiceOf: () => undefined,
    },
    waits: { pause: 0, still: 3_600_000 },
    ...more,
  });
  const callId = 'call-1';
  calls.start({ callId, sessionId: SESSION, language: 'en-US' } as BeginCall);
  let after = 0;
  return {
    calls,
    sent,
    /** Waits for the next news of a kind, and has played everything up to `played`. */
    async news(isIt: (one: CallNews) => boolean, played = 0): Promise<CallNews> {
      for (;;) {
        for (const one of await calls.next({ callId, after, played })) {
          after = one.n;
          if (isIt(one)) return one;
        }
      }
    },
    says: (utterance: number, text: string, isOverSpeech = false) => calls.takeWords({ callId, utterance, text, isOverSpeech }),
    sound: (utterance: number, dataBase64: string, quietMs?: number) =>
      calls.takeSound({ callId, utterance, offset: 0, dataBase64, ...(quietMs === undefined ? {} : { quietMs }) }),
    agent: (event: object) => tell({ sessionId: SESSION, turnId: TURN, ...event } as SessionEvent),
    hangUp: () => calls.end(callId),
  };
}
const isSent = (one: CallNews): boolean => one.type === 'heard' && one.isSent;

describe('calls', () => {
  test('a thought with a pause in it is one message, unless the agent has done something for its first half', async () => {
    const { calls, sent, news, says, agent } = onCall();
    says(1, 'Write to my brother');
    await news(isSent);
    says(2, 'that I come on Friday.');
    expect(await news(isSent)).toMatchObject({ text: 'Write to my brother that I come on Friday.' });
    agent({ type: 'turn.started' });
    agent({ type: 'turn.tool_call', toolCall: {} });
    says(3, 'And at eight.');
    expect(await news(isSent)).toMatchObject({ text: 'And at eight.' });
    expect(sent.map(({ text, goesOn }) => [text, goesOn?.text])).toEqual([
      ['Write to my brother', undefined],
      ['that I come on Friday.', 'Write to my brother'],
      ['And at eight.', undefined],
    ]);
    calls.dispose();
  });

  test('after an answer was silenced or stopped, what is said next takes no place of it in the chat', async () => {
    const { calls, sent, news, says, agent } = onCall();
    const isDone = (): Promise<CallNews> => news(isSent);
    says(1, 'What is the weather like?');
    await isDone();
    agent({ type: 'turn.started' });
    agent({ type: 'turn.delta', delta: 'It is sunny. ' });
    await news(({ type }) => type === 'speech');
    says(1, '');
    says(2, 'And who is there?');
    await isDone();
    agent({ type: 'turn.started', turnId: 'turn-2' });
    agent({ type: 'turn.cancelled', turnId: 'turn-2' });
    says(3, 'What is it called?');
    await isDone();
    expect(sent).toEqual(['What is the weather like?', 'And who is there?', 'What is it called?'].map((text) => ({ text, goesOn: undefined })));
    calls.dispose();
  });

  test('nothing more of an answer is spoken once the person speaks, and the agent hears how far it came', async () => {
    const { calls, sent, news, says, agent } = onCall();
    agent({ type: 'turn.started' });
    agent({ type: 'turn.delta', delta: 'The train leaves at nine. ' });
    const first = await news(({ type }) => type === 'speech');
    agent({ type: 'turn.delta', delta: 'Take an umbrella with you, because it rains all day. Bring some money too. ' });
    const second = await news(({ type }) => type === 'speech', first.n);
    // Its own words out of the loudspeaker are not taken for the person
    expect(says(1, 'take an umbrella with you because it rains', true)).toBe(false);
    expect(says(1, 'What did you say about the train?', true)).toBe(true);
    const news2: CallNews[] = [];
    await news((one) => { news2.push(one); return isSent(one); }, second.n);
    expect(news2.some(({ type }) => type === 'speech')).toBe(false);
    expect(sent.map(({ text }) => text)).toEqual(['What did you say about the train?']);
    const note = calls.noteFor(SESSION, 'turn-2')!;
    expect(note).toContain('umbrella');
    expect(note).not.toContain('money');
    calls.dispose();
  });

  test('what could not be written down is kept, and so is what was being said when the app was gone', async () => {
    const kept: Buffer[] = [];
    const loud = Buffer.from(Int16Array.from({ length: 3_200 }, (_, i) => (i % 40 < 20 ? 9_000 : -9_000)).buffer);
    const failing = onCall({ writeDown: () => Promise.reject(new Error('The service is off')), keep: (pcm) => kept.push(pcm) });
    failing.sound(1, loud.toString('base64'), 200);
    expect(await failing.news(({ type }) => type === 'problem')).toMatchObject({ of: 'hearing', text: 'The service is off' });
    expect(kept.map(({ length }) => length)).toEqual([loud.length]);
    failing.calls.dispose();

    const cutOff = onCall({ keep: (pcm) => kept.push(pcm) });
    cutOff.sound(1, loud.toString('base64'));
    cutOff.calls.dispose();
    expect(kept.map(({ length }) => length)).toEqual([loud.length, loud.length]);
    expect([...failing.sent, ...cutOff.sent]).toEqual([]);
  });
});
