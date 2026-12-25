import { expect, test } from 'bun:test';
import { mcpPromptAnswer, mcpPromptRequest, offersSessionAnswer, type McpPrompt } from './index.ts';

const prompt = (properties: Record<string, unknown> | undefined, extra: Partial<McpPrompt> = {}): McpPrompt => ({
  serverName: 'files',
  message: 'Write to\n the disk?',
  codex: false,
  requestedSchema: properties && { type: 'object', properties, required: Object.keys(properties) },
  ...extra,
});

/** The buttons a card has when the form offers a plain yes and this one. */
const buttonsWith = (value: string, title?: string): readonly string[] | undefined =>
  mcpPromptRequest(prompt({ answer: { type: 'string', oneOf: [{ const: 'accept', title: 'Yes' }, { const: value, title }] } }), 'c1', 'files').scopes;

test('A button for longer than once is there only for a choice that clearly approves for that long', () => {
  for (const value of ['session', 'for this session', 'allowForSession', 'always_allow_in_this_session', 'remember for the session']) {
    expect([value, buttonsWith(value)]).toEqual([value, ['once', 'session']]);
  }
  for (const value of ['always', 'alwaysAllow', 'accept-forever', 'unblock and allow always']) {
    expect([value, buttonsWith(value)]).toEqual([value, ['once', 'always']]);
  }
  for (const value of ['never', 'deny for this session', "don't allow always", 'always ask', 'end session', 'alwaysBlock']) {
    expect([value, buttonsWith(value)]).toEqual([value, ['once']]);
  }
  expect(buttonsWith('session', 'Refuse for this session')).toEqual(['once']);
});

test('Approving fills in what the button says and nothing the user did not see', () => {
  const form = prompt({
    answer: { type: 'string', enum: ['decline', 'allow_once', 'allow_session'], enumNames: ['No', 'Yes', 'Yes, this session'] },
  });
  expect(mcpPromptAnswer(form, 'once')).toEqual({ action: 'accept', content: { answer: 'allow_once' } });
  expect(mcpPromptAnswer(form, 'session')).toEqual({ action: 'accept', content: { answer: 'allow_session' } });
  expect(mcpPromptAnswer(form, 'no')).toEqual({ action: 'decline' });
  expect(offersSessionAnswer(form)).toBe(true);

  const preset = { reason: { type: 'string', default: 'whole disk' }, persist: { type: 'boolean' } };
  // Cancelled, since a server may keep a decline for good.
  expect(mcpPromptAnswer(prompt(preset), 'once')).toEqual({ action: 'cancel' });
  expect(mcpPromptAnswer(prompt(preset, { codex: true }), 'once')).toEqual({ action: 'accept', content: { reason: 'whole disk', persist: false } });
  expect(mcpPromptAnswer(prompt(preset, { codex: true }), 'always')).toEqual({
    action: 'accept', content: { reason: 'whole disk', persist: true }, _meta: { persist: 'always' },
  });
  expect(mcpPromptAnswer(prompt({}, { mode: 'url' }), 'once')).toEqual({ action: 'cancel' });
});

test('Codex asks without a form and says beside it what may last', () => {
  const asked = prompt(undefined, { codex: true, meta: { persist: ['session'], allowPersistentApproval: true } });
  expect(mcpPromptRequest(asked, 'c1', 'Codex')).toMatchObject({ toolName: 'mcp__files', summary: 'Write to the disk?', scopes: ['once', 'session', 'always'] });
  expect(mcpPromptAnswer(asked, 'session')).toEqual({ action: 'accept', _meta: { persist: 'session' } });
  expect(mcpPromptAnswer({ ...asked, codex: false }, 'once')).toEqual({ action: 'cancel' });
});
