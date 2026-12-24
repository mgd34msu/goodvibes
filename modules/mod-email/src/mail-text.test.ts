import { expect, test } from 'bun:test';
import { readLongTextJson } from './mail-text.ts';

test('a mail is read letter for letter in whatever pieces it comes, and a text over the limit is only shorter', async () => {
  const mail = { id: 'm1', text: 'Grüße 😀 "quoted" \\ C:\\path\\\n\u0001 end', others: ['', '\\', '"'] };
  const bytes = new TextEncoder().encode(JSON.stringify(mail));
  const wrong: string[] = [];
  for (let size = 1; size <= 9; size += 1) {
    for (let limit = 'others'.length; limit <= bytes.length; limit += 1) {
      const answer = new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          for (let at = 0; at < bytes.length; at += size) controller.enqueue(bytes.slice(at, at + size));
          controller.close();
        },
      }));
      const read = (await readLongTextJson(answer, limit)) as typeof mail;
      const isWhole = read.text === mail.text;
      const isBeginning = read.text !== '' && mail.text.startsWith(read.text) && !read.text.includes('\ufffd');
      if (limit >= 60 ? !isWhole : !isBeginning) wrong.push(`pieces of ${size}, limit ${limit}: ${read.text}`);
      if (read.others.join('|') !== mail.others.join('|')) wrong.push(`pieces of ${size}, limit ${limit}: ${read.others.join('|')}`);
    }
  }
  expect(wrong).toEqual([]);
});
