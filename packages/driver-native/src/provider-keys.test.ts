import { expect, test } from 'bun:test';
import { tmpdir } from 'node:os';
import { noteAfter } from '@goodvibes/contracts';
import { ToolRegistry } from '@goodvibes/tools-core';
import { NativeAgentDriver, PROVIDER_KEYS_SENT_TO } from './index.ts';
import { BUILTIN_PROVIDERS, type BuiltinProviderSpec } from './provider-catalog.ts';

const FIRST = 'https://first.example.test/v1';
const SECOND = 'https://second.example.test/v1';
const KEY = ['made', 'up', 'key'].join('-');

/** What the second server gets when it is asked for a reply and for its models, with a key that was saved while the variable named another one. */
async function sentToSecond({ id, apiKeyEnv, baseUrlEnv }: BuiltinProviderSpec, savedAt: string): Promise<{ readonly requests: readonly string[]; readonly said: string }> {
  const nothing = (): undefined => undefined;
  const note = noteAfter(apiKeyEnv ?? '', {
    isNew: true, note: undefined, before: nothing, after: nothing, env: (name) => (name === baseUrlEnv ? savedAt : undefined), more: PROVIDER_KEYS_SENT_TO,
  });
  const requests: string[] = [];
  const driver = new NativeAgentDriver({
    tools: new ToolRegistry(),
    maxRetries: 0,
    env: { [baseUrlEnv ?? '']: SECOND, GOOGLE_VERTEX_PROJECT_ID: 'made-up-project' },
    secretResolver: (name) => (name === apiKeyEnv ? KEY : undefined),
    savedFor: (name) => (name === apiKeyEnv ? note : undefined),
    dnsLookupFn: async () => [{ address: '93.184.216.34' }],
    fetchImpl: async (url, init) => {
      const request = `${String(url)} ${JSON.stringify([...new Headers(init?.headers)])} ${String(init?.body)}`;
      if (request.includes('second.example.test')) requests.push(request);
      return Response.json({ error: { message: 'Unauthorized' } }, { status: 401 });
    },
  });
  const session = await driver.startSession({ sessionId: id, cwd: tmpdir(), model: `${id}/made-up` });
  const said = await session.sendTurn('hello', {
    onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => true,
  }, new AbortController().signal).then(({ content }) => content, String);
  await driver.discoverProviderModels(id).catch(() => {});
  await session.stop();
  return { requests, said };
}

test('the saved key of a provider goes to no server but the one it was saved for', async () => {
  const providers = BUILTIN_PROVIDERS.filter(({ apiKeyEnv, baseUrlEnv }) => apiKeyEnv !== undefined && baseUrlEnv !== undefined && PROVIDER_KEYS_SENT_TO.has(apiKeyEnv));
  expect(providers.length).toBeGreaterThan(40);
  await Promise.all(providers.map(async (spec) => {
    const { id } = spec;
    const [forOther, forIt] = await Promise.all([sentToSecond(spec, FIRST), sentToSecond(spec, SECOND)]);
    expect([id, forOther.requests.filter((request) => request.includes(KEY))]).toEqual([id, []]);
    expect([id, forOther.said]).toEqual([id, expect.stringContaining('is not sent to https://second.example.test')]);
    expect([id, forIt.requests.some((request) => request.includes(KEY))]).toEqual([id, true]);
  }));
});
