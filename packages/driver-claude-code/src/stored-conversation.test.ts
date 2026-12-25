import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClaudeCodeAgentDriver } from './index.ts';

const PICTURE = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const SESSION = '0b8f3c52-6f0e-4b3e-9a43-5d2f0c1f7a11';

/** The entries of a conversation as Claude Code writes them, each behind the one before it. */
function transcript(cwd: string, entries: ReadonlyArray<Readonly<Record<string, unknown>>>): string {
  let parentUuid: string | null = null;
  return entries.map((entry, i) => {
    const uuid = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
    const line = JSON.stringify({
      parentUuid, uuid, cwd, sessionId: SESSION, isSidechain: false, userType: 'external', version: '2.1.300',
      timestamp: new Date(Date.UTC(2026, 5, 1, 10, 0, i)).toISOString(), ...entry,
    });
    parentUuid = uuid;
    return `${line}\n`;
  }).join('');
}

test('a conversation of Claude Code is read whole, with what was said, thought and done, and without what nobody typed', async () => {
  const config = mkdtempSync(join(tmpdir(), 'gv-claude-import-'));
  // Claude Code names the folder after the real path, and the temp folder of macOS is behind a link.
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'gv.claude-import-work-')));
  const folder = join(config, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
  mkdirSync(folder, { recursive: true });
  const user = (content: unknown, more = {}) => ({ type: 'user', message: { role: 'user', content }, ...more });
  const claude = (id: string, block: unknown, model = 'claude-opus-5-6') =>
    ({ type: 'assistant', message: { id, role: 'assistant', model, content: [block] } });
  writeFileSync(join(folder, `${SESSION}.jsonl`), transcript(cwd, [
    user('<system-reminder>The date is known.</system-reminder>\nWhy does the shop not open?'),
    claude('m1', { type: 'thinking', thinking: 'Look at the door first.', signature: 's' }),
    claude('m1', { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: join(cwd, 'door.ts') } }),
    user([{ type: 'tool_result', tool_use_id: 't1', content: '1\topen = false' }], {
      toolUseResult: { type: 'text', file: { filePath: join(cwd, 'door.ts'), content: 'open = false', startLine: 1 } },
    }),
    claude('m2', { type: 'text', text: 'The door is shut in `door.ts`.' }),
    user('<local-command-caveat>Not for you.</local-command-caveat>', { isMeta: true }),
    user('<command-message>review</command-message>\n<command-name>/review</command-name>\n<command-args>door.ts</command-args>'),
    claude('m3', { type: 'text', text: 'One line is wrong.' }),
    {
      type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted', parentUuid: null,
      logicalParentUuid: '00000000-0000-4000-8000-000000000007', compactMetadata: { trigger: 'auto', preTokens: 100 },
    },
    user('This session is being continued from a previous conversation.', { isCompactSummary: true, isVisibleInTranscriptOnly: true }),
    user([{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: PICTURE } }, { type: 'text', text: 'Open it like this.' }]),
    claude('m4', { type: 'tool_use', id: 't2', name: 'Edit', input: { file_path: join(cwd, 'door.ts') } }, 'claude-sonnet-5-6'),
    user([{ type: 'tool_result', tool_use_id: 't2', content: 'The file was changed.' }], {
      toolUseResult: {
        filePath: join(cwd, 'door.ts'),
        structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-open = false', '+open = true'] }],
      },
    }),
    claude('m5', { type: 'tool_use', id: 't3', name: 'Bash', input: { command: 'bun test' } }, 'claude-sonnet-5-6'),
    user([{ type: 'text', text: '[Request interrupted by user for tool use]' }]),
  ]));

  const driver = new ClaudeCodeAgentDriver({ spawnImpl: () => { throw new Error('Claude Code must not be started'); }, env: { CLAUDE_CONFIG_DIR: config } });
  const conversations = await driver.openConversations({});
  const { conversations: [listed, ...others] } = await conversations.list({ cwd, limit: 50 });
  expect(others).toEqual([]);
  expect(listed).toMatchObject({ id: SESSION, cwd });

  const read = await conversations.read({ id: SESSION, cwd });
  expect(read).toMatchObject({ cwd, model: 'claude-sonnet-5-6', leftOut: 0 });
  expect(read.messages.map(({ role, content, deliveryState }) => [role, content, deliveryState])).toEqual([
    ['user', 'Why does the shop not open?', 'sent'],
    ['assistant', 'The door is shut in `door.ts`.', 'sent'],
    ['user', '/review door.ts', 'sent'],
    ['assistant', 'One line is wrong.', 'sent'],
    ['user', 'Open it like this.', 'sent'],
    ['assistant', '', 'cancelled'],
  ]);
  const [, first, , , asked, last] = read.messages;
  expect(first).toMatchObject({
    thinking: 'Look at the door first.',
    parts: [{ kind: 'thinking', at: 0 }, { kind: 'tool', callId: 't1' }, { kind: 'text', at: 0 }],
    tools: [{ callId: 't1', toolName: 'Read', label: 'Reading door.ts', status: 'done', output: { kind: 'code', path: 'door.ts' } }],
    outputs: [{ callId: 't1', text: 'open = false' }],
    startedAt: Date.UTC(2026, 5, 1, 10, 0, 1),
    endedAt: Date.UTC(2026, 5, 1, 10, 0, 4),
  });
  expect(asked!.attachments).toMatchObject([{ mimeType: 'image/png', dataBase64: PICTURE }]);
  expect(last!.tools).toMatchObject([
    { callId: 't2', label: 'Editing door.ts', status: 'done', output: { kind: 'diff', added: 1, removed: 1 } },
    { callId: 't3', label: 'Running bun test', status: 'cancelled' },
  ]);
});
