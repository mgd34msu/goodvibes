import { Database } from 'bun:sqlite';
import { afterAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AntigravityHelpers } from './helpers.ts';
import { watchAntigravityPrompt } from './turn-outcome.ts';

const root = mkdtempSync(join(tmpdir(), 'gv-agy-outcome-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const geminiDir = join(root, 'gemini');
const appDataDir = join(geminiDir, 'antigravity-acp');
const paths = { profileDir: root, geminiDir, appDataDir };

const MESSAGE = 14;
const ANSWER = 15;
const ERROR = 17;
/** Field 20 of an answer, which holds a text or, in field 7, the call of a tool. */
const said = new Uint8Array([0xa2, 0x01, 0x04, 0x0a, 0x02, 0x6f, 0x6b]);
const callsTool = new Uint8Array([0xa2, 0x01, 0x04, 0x3a, 0x02, 0x6f, 0x6b]);

function conversation(): { id: string; write: (type: number, payload?: Uint8Array | string) => void } {
  const id = randomUUID();
  mkdirSync(join(appDataDir, 'conversations'), { recursive: true });
  const log = new Database(join(appDataDir, 'conversations', `${id}.db`), { create: true });
  log.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)');
  return {
    id,
    write: (type, payload = said) => {
      const bytes = typeof payload === 'string' ? new TextEncoder().encode(payload) : payload;
      log.query('INSERT INTO steps (step_type, status, step_format, step_payload) VALUES (?, 3, 0, ?)').run(type, bytes);
    },
  };
}

test('a reply agy calls finished is a failure when its log ends with an error, and says what to do', () => {
  const outcome = (error: string, answeredBefore = false) => {
    const { id, write } = conversation();
    write(MESSAGE);
    write(ERROR, 'Error 503, Message: from an earlier turn, Status: UNAVAILABLE');
    const watch = watchAntigravityPrompt(paths, id, undefined);
    write(MESSAGE);
    if (answeredBefore) write(ANSWER);
    write(ERROR, error);
    return watch.outcome('end_turn');
  };
  const reset = new Date(Date.now() + 3 * 86_400_000).toISOString();
  expect(outcome(`Error 429, Message: no, Status: RESOURCE_EXHAUSTED, Details: [map[reason:QUOTA_EXHAUSTED quotaResetTimeStamp:${reset}]]`))
    .toMatchObject({ message: expect.stringContaining('limit is used up. It resets') });
  expect(outcome('INVALID_ARGUMENT (code 400): messages.3.content.0: Invalid `signature` in `thinking` block'))
    .toMatchObject({ losesConversation: true });
  expect(outcome('{"error":{"code":403,"details":[{"reason":"VALIDATION_REQUIRED","metadata":{"validation_url":"https://accounts.google.com/x?a\\u003d1"}}]}}'))
    .toMatchObject({ message: expect.stringContaining('https://accounts.google.com/x?a=1') });
  expect(outcome('{"details":[{"reason":"VALIDATION_REQUIRED","metadata":{"validation_url":"https://google.com.example/"}}]}'))
    .toMatchObject({ message: expect.not.stringContaining('example') });
  // What was only a disturbance is tried again when the model had already begun.
  const lost = 'request failed: Post "https://service.example/x": connection reset by peer';
  expect(outcome(lost, true)).toMatchObject({ goOnWith: 'continue' });
  expect(outcome(lost)).not.toHaveProperty('goOnWith');
});

test('a prompt agy never answers is over only when its log has the whole reply', () => {
  const unanswered = (steps: ReadonlyArray<readonly [number, Uint8Array?]>, steers = false) => {
    const { id, write } = conversation();
    const first = watchAntigravityPrompt(paths, id, undefined);
    if (steers) write(MESSAGE);
    const watch = steers ? watchAntigravityPrompt(paths, id, first) : first;
    for (const [type, payload] of steps) write(type, payload);
    return watch.outcome('end_turn', true);
  };
  expect(unanswered([[MESSAGE], [ANSWER]])).toBe('completed');
  expect(unanswered([[MESSAGE], [ANSWER, callsTool]])).toBeUndefined();
  expect(unanswered([[MESSAGE]])).toBeUndefined();
  // The answer to the message before is not the one to a message that was added to it.
  expect(unanswered([[ANSWER]], true)).toBeUndefined();
  expect(unanswered([[MESSAGE], [ANSWER]], true)).toBe('completed');
});

test('a helper is at work until it has reported, and again once it is told something', async () => {
  const session = randomUUID();
  const helper = randomUUID();
  const write = (agent: string, folder: string, name: string, value: unknown): void => {
    const path = join(appDataDir, 'brain', agent, '.system_generated', folder);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, `${name}.json`), JSON.stringify(value));
  };
  const at = (minute: number): string => `2026-12-24T10:0${minute}:00Z`;
  const now = async () => (await new AntigravityHelpers(paths).helpers(session, new Set(['call-1'])))
    .map(({ callId, title, isWorking, report }) => [callId, title, isWorking, report]);

  write(session, 'subagents', helper, { conversationId: helper, subagentDescriptor: { role: 'Scout' } });
  write(helper, 'messages', 'start', {
    sender: session, timestamp: at(0), sourceMetadata: { tool: { toolCall: { id: 'call-1', name: 'invoke_subagent' } } },
  });
  expect(await now()).toEqual([['call-1', 'Scout', true, undefined]]);
  write(session, 'messages', 'report', { sender: helper, timestamp: at(1), content: 'found it' });
  expect(await now()).toEqual([['call-1', 'Scout', false, 'found it']]);
  write(helper, 'messages', 'more', { sender: session, timestamp: at(2), content: 'look again' });
  expect(await now()).toEqual([['call-1', 'Scout', true, 'found it']]);
  // Files that cannot be read prove nothing.
  write(session, 'messages', 'report-2', { sender: helper, timestamp: at(3), content: 'nothing new' });
  writeFileSync(join(appDataDir, 'brain', helper, '.system_generated', 'messages', 'broken.json'), '{');
  expect((await now())[0]?.[2]).toBe(true);
});
