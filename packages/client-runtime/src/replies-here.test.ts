import { describe, expect, test } from 'bun:test';
import type { EventEnvelope, MessageRecord } from '@goodvibes/contracts';
import { markOfText } from '@goodvibes/contracts/texts-once';
import { applyReply, askForReply, withTextsHere } from './replies-here.ts';
import { createInitialClientState, type ClientRuntimeState } from './state-reducer.ts';

const reply = (content: string): MessageRecord => ({
  id: 'reply', sessionId: 's', turnId: 't', role: 'assistant', content, deliveryState: 'streaming', createdAt: 1, updatedAt: 1,
});
const having = (content: string, cursor = 0): ClientRuntimeState => ({
  ...createInitialClientState(), messagesBySession: { s: [reply(content)] }, messageCursorById: { reply: cursor },
});
/** The end of a reply, as the service sends it to an app that has its text already. */
const endOf = (content: string): EventEnvelope => ({
  seq: 9, eventId: 'end', ts: 2, sessionId: 's', event: { type: 'turn.completed', sessionId: 's', turnId: 't', assistantMessageId: 'reply', content: '' },
  textsLeftOut: { content: markOfText(content) },
});

describe('the end of a reply without its text', () => {
  test('gets the text that is here, and says when that is another one', () => {
    const whole = withTextsHere(having('Some words'), endOf('Some words'));
    expect(whole.envelope.event).toMatchObject({ type: 'turn.completed', content: 'Some words' });
    expect(whole.envelope.textsLeftOut).toBeUndefined();
    expect(whole.lacking).toBeUndefined();
    // As long, with other letters; longer; shorter; nothing
    for (const here of ['Some sword', 'Some words.', 'Some', '']) {
      const { envelope, lacking } = withTextsHere(having(here), endOf('Some words'));
      expect(envelope.event).toMatchObject({ content: here });
      expect(lacking).toEqual({ sessionId: 's', messageId: 'reply' });
    }
  });

  test('when only its last words are missing, those are asked for', async () => {
    const { cursor, message } = await askForReply(having('Some '), { sessionId: 's', messageId: 'reply' }, async ({ held }) => {
      expect(held.content).toEqual(markOfText('Some '));
      return { cursor: 9, message: { ...reply('words'), deliveryState: 'sent' }, goesOnAt: { content: 5, thinking: 0 } };
    });
    expect({ cursor, message }).toMatchObject({ cursor: 9, message: { content: 'Some words', deliveryState: 'sent' } });
  });

  test('an answer from before the last change of the reply is not put in its place', () => {
    const message: MessageRecord = { ...reply('Some words'), deliveryState: 'sent' };
    expect(applyReply(having('Some', 9), { cursor: 8, message })).toBeUndefined();
    expect(applyReply(having('Some', 9), { cursor: 9, message })?.messagesBySession['s']).toEqual([message]);
  });
});
