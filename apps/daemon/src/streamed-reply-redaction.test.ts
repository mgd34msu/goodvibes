import { describe, expect, test } from 'bun:test';
import { applyEnvelope, createInitialClientState } from '@goodvibes/client-runtime';
import { partTexts, type EventEnvelope, type MessagePart, type MessageRecord, type SessionEvent } from '@goodvibes/contracts';
import { buildDeltaAckEnvelope } from '@goodvibes/kernel';
import { redactExportText } from '@goodvibes/redaction';
import { cleanShownMessage } from './export-redaction.ts';
import { CleanedReplies } from './streamed-reply-redaction.ts';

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

  test('has each word above or below a call as it was written, wherever the call comes', () => {
    for (let callAt = 1; callAt < text.length; callAt += 1) {
      let written = '';
      const partsOf = (content: string): MessagePart[] => [
        { kind: 'text', at: 0 },
        ...(content.length >= callAt ? [{ kind: 'tool', callId: 'call' } as const] : []),
        ...(content.length > callAt && content.slice(callAt).trim() ? [{ kind: 'text', at: callAt } as const] : []),
      ];
      const replies = new CleanedReplies(() => ({ ...reply(written), parts: partsOf(written) }));
      let state = createInitialClientState();
      let seq = 0;
      const send = (event: SessionEvent, isStored: boolean): void => {
        const envelope: EventEnvelope = { seq: isStored ? (seq += 1) : 0, eventId: `e${seq}`, ts: 1, sessionId: 's', event };
        for (const out of replies.inPlaceOf(envelope, envelope, context)) state = applyEnvelope(state, out);
      };
      send({ type: 'message.upserted', message: { ...reply(''), parts: [] } }, true);
      for (const [from, to] of [[0, callAt], [callAt, text.length]] as const) {
        for (let at = from; at < to; at += 4) {
          const piece: SessionEvent = {
            type: 'turn.delta', sessionId: 's', turnId: 't', assistantMessageId: 'reply', offset: at, delta: text.slice(at, Math.min(to, at + 4)),
          };
          written = text.slice(0, Math.min(to, at + 4));
          send(piece, false);
          send(piece, true);
        }
        if (to === callAt) send({ type: 'turn.tool_call', sessionId: 's', turnId: 't', tool: { callId: 'call', toolName: 'exec', label: 'exec', status: 'running', startedAt: 1 } }, true);
      }
      const ended = cleanShownMessage({ ...reply(text), parts: partsOf(text), deliveryState: 'sent' }, context);
      send({ type: 'turn.completed', sessionId: 's', turnId: 't', assistantMessageId: 'reply', content: ended.content }, true);
      const wordsOf = ({ content, parts = [] }: MessageRecord): readonly string[] => {
        const texts = partTexts(parts, content);
        return parts.map((part) => texts.get(part)?.trim() ?? part.kind);
      };
      expect(wordsOf(state.messagesBySession['s']![0]!)).toEqual(wordsOf(ended));
      // What is hidden as one stays above the call as a whole.
      const cut = [...text.matchAll(/Alice Miller|\/home\/alice|alice/g)].find(({ index, 0: value }) => index < callAt && callAt < index + value.length);
      const above = redactExportText(text.slice(0, cut ? cut.index + cut[0].length : callAt), context);
      expect(wordsOf(ended)).toEqual([above.trim(), 'tool', ended.content.slice(above.length).trim()]);
    }
  });
});
