import { describe, expect, test } from 'bun:test';
import { answerFormOf, inForm } from './structured-output.ts';
import { answerAs, WishKeeper, type ReplyWishes } from './reply-constraints.ts';
import type { ParsedLlmResponse } from './wire-shared.ts';

/** An answer in these pieces, from a provider that takes the limit it is told, or `taken`. */
async function answered(wishes: ReplyWishes, pieces: readonly string[], end: Partial<ParsedLlmResponse> = {}, taken: number | undefined = wishes.longest) {
  const keeper = new WishKeeper(wishes);
  let text = '';
  let sent = 0;
  await keeper.ask(new AbortController().signal, { onDelta: (piece) => { text += keeper.pass(piece); } }, async (signal, { onDelta }, wished) => {
    wished?.onTaken?.(taken);
    for (const piece of pieces) {
      signal.throwIfAborted();
      onDelta(piece);
      sent += 1;
    }
    return { text: pieces.join(''), toolCalls: [], ...end };
  });
  text += keeper.rest();
  return { text, sent, end: keeper.end };
}

describe('what a program asks of a reply', () => {
  test('it ends before the first stop text, however the pieces are cut, and the request with it', async () => {
    expect(await answered({ stop: ['END', 'never'] }, ['one E', 'N', 'D two', ' three'])).toEqual({ text: 'one ', sent: 3, end: 'stop' });
    expect(await answered({ stop: ['three', 'two three'] }, ['one two', ' three'])).toEqual({ text: 'one ', sent: 2, end: 'stop' });
    expect(await answered({ stop: ['ENDE'] }, ['one EN', 'D two E', 'ND'])).toEqual({ text: 'one END two END', sent: 3, end: undefined });
  });

  test('it ends at its longest length, also with a provider that takes none', async () => {
    const usage = { inputTokens: 1, outputTokens: 2 };
    expect((await answered({ longest: 2 }, ['one two'], { usage, finishReason: 'length' })).end).toBe('length');
    // The model has a shorter one of its own, or just came to its end.
    expect((await answered({ longest: 9 }, ['one two'], { usage, finishReason: 'length' })).end).toBeUndefined();
    expect((await answered({ longest: 2 }, ['one two'], { usage, finishReason: 'stop' })).end).toBeUndefined();
    const keeper = new WishKeeper({ longest: 2 });
    let text = '';
    await keeper.ask(new AbortController().signal, { onDelta: (piece) => { text += keeper.pass(piece); } }, async (_signal, { onDelta }, wished) => {
      wished?.onTaken?.(undefined);
      onDelta('123456');
      onDelta('789');
      return { text: '123456789', toolCalls: [] };
    });
    expect([text, keeper.end]).toEqual(['12345678', 'length']);
  });

  test('thinking that takes the whole length goes out again once, never without end', async () => {
    const keeper = new WishKeeper({ longest: 2 });
    const told: (number | undefined)[] = [];
    const again: boolean[] = [];
    for (let i = 0; i < 2; i += 1) {
      await keeper.ask(new AbortController().signal, { onDelta: () => {} }, async (_signal, _callbacks, wished) => {
        told.push(wished?.longest);
        wished?.onTaken?.(2);
        return { text: '', toolCalls: [], finishReason: 'length', usage: { inputTokens: 1, outputTokens: 2 } };
      });
      again.push(keeper.isToRepeat);
    }
    expect([told, again]).toEqual([[2, undefined], [true, false]]);
  });

  test('only what has the form counts, and what is wrong with the rest can be said', () => {
    const schema = {
      type: 'object', required: ['name'], additionalProperties: false,
      properties: { name: { type: 'string', pattern: '^[a-z]+$' }, sizes: { type: 'array', items: { type: 'integer', minimum: 1 } }, next: { anyOf: [{ type: 'null' }, { $ref: '#' }] } },
    };
    const form = answerFormOf({ type: 'json_schema', json_schema: { name: 'thing', schema } })!;
    for (const fits of ['{"name":"a"}', '{"name":"a","sizes":[1,2],"next":{"name":"b","next":null}}']) {
      expect(inForm(form, fits)).toEqual({ text: fits });
      expect(inForm(form, `Here it is:\n\`\`\`json\n${fits}\n\`\`\`\nAnything else?`)).toEqual({ text: fits });
      expect(inForm(form, `It is ${fits}, I think.`)).toEqual({ text: fits });
    }
    for (const wrong of ['', 'a', '[]', '{}', '{"name":"A"}', '{"name":"a","more":1}', '{"name":"a","sizes":[0]}', '{"name":"a","sizes":[1.5]}', '{"name":"a","next":{"name":1}}']) {
      expect(inForm(form, wrong)).toHaveProperty('wrong');
    }
    // One that leads nowhere rules nothing out.
    expect(inForm({ note: '', schema: { $ref: '#' } }, '1')).toEqual({ text: '1' });
    expect(answerAs(new WishKeeper({ form }), 'I look. Hm.', 'Hm.', false)).toEqual({ text: 'Hm.', isCutOff: false, wrong: 'It is not JSON.' });
    expect(answerFormOf({ type: 'text' })).toBeUndefined();
  });
});
