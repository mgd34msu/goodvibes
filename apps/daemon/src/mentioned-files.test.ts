import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { withOtherText, withoutFileTexts } from '@goodvibes/contracts';
import { withMentionedFiles, type MentionedFilesOptions } from './mentioned-files.ts';

let root: string;
let folder: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'gv-named-files-')));
  folder = join(root, 'project');
  mkdirSync(join(folder, 'docs'), { recursive: true });
  writeFileSync(join(root, 'outside.md'), 'NOT FOR THE MODEL');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const send = (content: string, options: Partial<MentionedFilesOptions> = {}): Promise<string> =>
  withMentionedFiles(content, { folder, mayRead: async () => true, roomFor: async () => 100_000, isOwnAgent: true, ...options });

const shown = (content: string): Record<string, string> =>
  Object.fromEntries(withoutFileTexts(content).files.map(({ name, isCut, missing }) => [name, missing ?? (isCut ? 'cut' : 'whole')]));

test('sends the files along that a message names, however they are called and however many there are', async () => {
  for (const name of ['my notes.md', 'docs/übersicht.md', "docs/it's.md"]) writeFileSync(join(folder, name), `in ${name}`);
  const many = Array.from({ length: 20 }, (_, i) => `part-${i}.md`);
  for (const name of many) writeFileSync(join(folder, name), 'x');

  const text = `see @"my notes.md", (@docs/übersicht.md) @docs/it's.md, a@mail.example and @nobody ${many.map((name) => `@${name}`).join(' ')}`;
  const sent = await send(text);
  expect(withoutFileTexts(sent).text).toBe(text);
  expect(Object.keys(shown(sent))).toEqual(['my notes.md', 'docs/übersicht.md', "docs/it's.md", ...many]);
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
  expect(withoutFileTexts(pasted)).toEqual({ text: pasted, files: [] });
  for (const stored of ['<file path="plain.md">\nthen\n</file>\n\nread @plain.md', 'read @plain.md\n\n<file path="plain.md">\nthen\n</file>']) {
    expect(withoutFileTexts(stored).text).toBe('read @plain.md');
    const sent = await send(withOtherText(stored, 'read @plain.md and @new.md'));
    expect(sent).toBe('read @plain.md and @new.md\n\n<file path="plain.md">\nthen\n</file>\n\n<file path="new.md">\nnew\n</file>');
    expect(await send(sent)).toBe(sent);
  }
});
