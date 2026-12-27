import { expect, test } from 'bun:test';
import { readLongTextJson } from './mail-text.ts';

test('a mail is read letter for letter in whatever pieces it comes, also a text that is read while it arrives', async () => {
  const short = 'Grüße 😀 "quoted" \\ C:\\path\\\n\u0001 end';
  const wrong: string[] = [];
  const read = async (json: string, size: number): Promise<unknown> => {
    const bytes = new TextEncoder().encode(json);
    return readLongTextJson(new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        for (let at = 0; at < bytes.length; at += size) controller.enqueue(bytes.slice(at, at + size));
        controller.close();
      },
    })), 'The mail service');
  };
  const escaped = (json: string): string => json.replace(/[^\0-\x7f]/g, (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`);
  // A long one is read in parts of 64 KB, which can end anywhere in it
  for (const { times, sizes } of [{ times: 1, sizes: [1, 2, 3, 4, 5, 6, 7, 8, 9] }, { times: 9_000, sizes: [1_021, 16_384, 65_537] }]) {
    const mail = { id: 'm1', text: short.repeat(times), others: ['', '\\', '"', { deep: `${short.repeat(times)}!` }] };
    for (const json of [JSON.stringify(mail), escaped(JSON.stringify(mail))]) {
      for (const size of sizes) if (!Bun.deepEquals(await read(json, size), mail)) wrong.push(`${times} times in pieces of ${size}`);
    }
  }
  expect(wrong).toEqual([]);
});
