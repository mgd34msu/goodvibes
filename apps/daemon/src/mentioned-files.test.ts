import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mentionOf, outputInMessage, sentParts, withOtherText } from '@goodvibes/contracts';
import { withMentionedFiles, type MentionedFilesOptions, type MessageToSend } from './mentioned-files.ts';

let root: string;
let folder: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'gv-named-files-')));
  folder = join(root, 'project');
  mkdirSync(join(folder, 'docs'), { recursive: true });
  writeFileSync(join(root, 'outside.md'), 'NOT FOR THE MODEL');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const sendMessage = (message: MessageToSend, options: Partial<MentionedFilesOptions> = {}): Promise<MessageToSend> => withMentionedFiles(message, {
  folder,
  mayRead: async () => true,
  roomFor: async () => 100_000,
  attach: async (file) => ({ ...file, dataBase64: 'its bytes' }),
  isOwnAgent: true,
  ...options,
});
const send = async (content: string, options: Partial<MentionedFilesOptions> = {}): Promise<string> =>
  (await sendMessage({ content, attachments: [] }, options)).content;

const shown = (content: string): Record<string, string> =>
  Object.fromEntries(sentParts(content).files.map(({ name, isCut, missing }) => [name, missing ?? (isCut ? 'cut' : 'whole')]));

test('sends the files along that a message names, however they are called and however many there are', async () => {
  const odd = ['docs/a "b" c.md', '"d.md', 'e\\f.md', 'docs/g \\"h.md', 'i\nj.md'];
  for (const name of ['my notes.md', 'docs/übersicht.md', "docs/it's.md", ...odd]) writeFileSync(join(folder, name), `in ${name}`);
  const many = Array.from({ length: 20 }, (_, i) => `part-${i}.md`);
  for (const name of many) writeFileSync(join(folder, name), 'x');

  const text = `see @"my notes.md", (@docs/übersicht.md) @docs/it's.md, a@mail.example and @nobody ${[...odd, ...many].map((name) => `@${mentionOf(name)}`).join(' ')}`;
  const sent = await send(text);
  expect(sentParts(sent).text).toBe(text);
  expect(Object.keys(shown(sent))).toEqual(['my notes.md', 'docs/übersicht.md', "docs/it's.md", ...odd, ...many]);
  expect(sent).toContain('in docs/übersicht.md');
});

test('keeps what is outside of the project or may hold secrets away from the model, and says so', async () => {
  writeFileSync(join(folder, '.env'), 'NOT FOR THE MODEL');
  symlinkSync(join(root, 'outside.md'), join(folder, 'link.md'));
  symlinkSync('.env', join(folder, 'other.md'));
  writeFileSync(join(folder, 'plain.md'), 'x');

  const sent = await send('@.env @link.md @other.md @../outside.md @docs');
  expect(sent).not.toContain('NOT FOR THE MODEL');
  expect(Object.keys(shown(sent))).toEqual(['.env', 'link.md', 'other.md', '../outside.md', 'docs']);
  expect(Object.values(shown(sent))).not.toContain('whole');
  expect(shown(await send('@plain.md', { mayRead: async () => false }))['plain.md']).toContain('permission level');
});

test('shares the room the model has between long files and names what is cut', async () => {
  writeFileSync(join(folder, 'long.log'), 'some words in a line\n'.repeat(20_000));
  writeFileSync(join(folder, 'short.md'), 'short');
  const sent = await send('@long.log @short.md', { roomFor: async () => 2_000 });
  expect(shown(sent)).toEqual({ 'long.log': 'cut', 'short.md': 'whole' });
  expect(sent.length).toBeLessThan(2_000 * 6);
});

test('shows a stored message without the texts of its files, and sends each file once when it is edited', async () => {
  writeFileSync(join(folder, 'plain.md'), 'now');
  writeFileSync(join(folder, 'new.md'), 'new');
  const pasted = 'look:\n\n<file path="other.md">\nnot named\n</file>';
  expect(sentParts(pasted)).toEqual({ text: pasted, files: [], outputs: [] });
  for (const stored of ['<file path="plain.md">\nthen\n</file>\n\nread @plain.md', 'read @plain.md\n\n<file path="plain.md">\nthen\n</file>']) {
    const withOutput = `${outputInMessage('npm test', '1', '2 failed')}\n\n${stored}`;
    expect(sentParts(withOutput)).toMatchObject({ text: 'read @plain.md', outputs: [{ command: 'npm test', output: '2 failed' }] });
    const sent = await send(withOtherText(withOutput, 'read @plain.md and @new.md'));
    expect(sent).toBe(`${outputInMessage('npm test', '1', '2 failed')}\n\nread @plain.md and @new.md\n\n<file path="plain.md">\nthen\n</file>\n\n<file path="new.md">\nnew\n</file>`);
    expect(await send(sent)).toBe(sent);
  }
});

test('attaches a picture that a message names, for as long as it names it', async () => {
  writeFileSync(join(folder, 'shot.png'), Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
  const sent = await sendMessage({ content: 'what is in @shot.png', attachments: [] });
  expect(sent.attachments).toEqual([expect.objectContaining({ name: 'shot.png', mimeType: 'image/png', dataBase64: 'its bytes' })]);
  expect(await sendMessage(sent)).toEqual(sent);
  expect(await sendMessage({ ...sent, content: withOtherText(sent.content, 'never mind') })).toEqual({ content: 'never mind', attachments: [] });
});
