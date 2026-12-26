import { describe, expect, test } from 'bun:test';
import { applyEnvelope, createInitialClientState } from '@goodvibes/client-runtime';
import type { EventEnvelope, MessageRecord, SessionEvent } from '@goodvibes/contracts';
import { buildDeltaAckEnvelope } from '@goodvibes/kernel';
import { redactExportText } from '@goodvibes/redaction';
import { cleanShownMessage } from './clean-messages.ts';
import { CleanedReplies } from './cleaned-replies.ts';

describe('a reply on a device with limited rights', () => {
  const context = { homeDirectory: '/home/alice', userName: 'alice', profileValues: ['Alice Miller'] };
  const text = 'Alice Miller has it in /home/alice/work, alice says, and /home/alice/more of Alice Miller';
  const atTheEnd = `${redactExportText(text, context)}\n\n> **Error:** broken off`;
  const reply = (content: string): MessageRecord => ({
    id: 'reply', sessionId: 's', turnId: 't', role: 'assistant', content, deliveryState: 'streaming', createdAt: 1, updatedAt: 1,
  });

  /** What the device shows once the whole text is written, when `comesInAt` was already there as it came. */
  const shownOf = (pieceChars: number, storedChars: number, comesInAt: number): string => {
    let seq = 0;
    let written = text.slice(0, comesInAt);
    const replies = new CleanedReplies(() => reply(written));
    let state = createInitialClientState();
    const send = (event: SessionEvent, isStored: boolean, cleaned = event, change = (envelope: EventEnvelope): EventEnvelope => envelope): void => {
      const envelope = change({ seq: isStored ? (seq += 1) : 0, eventId: `e${seq}`, ts: 1, sessionId: 's', event });
      for (const out of replies.inPlaceOf(envelope, cleaned === event ? envelope : { ...envelope, event: cleaned }, context)) state = applyEnvelope(state, out);
      const shown = state.messagesBySession['s']?.[0]?.content ?? '';
      expect(atTheEnd.startsWith(shown)).toBe(true);
    };
    const delta = (offset: number, chars: number): SessionEvent => ({
      type: 'turn.delta', sessionId: 's', turnId: 't', assistantMessageId: 'reply', offset, delta: text.slice(offset, offset + chars),
    });
    send({ type: 'message.upserted', message: reply(written) }, true, { type: 'message.upserted', message: cleanShownMessage(reply(written), context) });
    for (let stored = comesInAt; stored < text.length;) {
      const from = stored;
      stored = Math.min(text.length, from + storedChars);
      for (; written.length < stored;) {
        const at = written.length;
        written = text.slice(0, Math.min(stored, at + pieceChars));
        send(delta(at, written.length - at), false);
      }
      // The log follows, now and then for a device that has the text already, and else with the text itself.
      send(delta(from, stored - from), true, undefined, (envelope) => (from % 2 === 0 ? buildDeltaAckEnvelope(envelope)! : envelope));
    }
    send({ type: 'turn.failed', sessionId: 's', turnId: 't', assistantMessageId: 'reply', error: 'broken off' }, true);
    return state.messagesBySession['s']?.[0]?.content ?? '';
  };

  test('is whole and never shows what is hidden, however its pieces are cut and whenever the device comes in', () => {
    for (const pieceChars of [1, 3, 8]) {
      for (const storedChars of [5, 17]) {
        for (const comesInAt of [0, 6, 30]) expect(shownOf(pieceChars, storedChars, comesInAt)).toBe(atTheEnd);
      }
    }
  });
});
