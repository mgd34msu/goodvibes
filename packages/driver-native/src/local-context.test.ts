import { expect, test } from 'bun:test';
import { isOwnServer, localContextOf } from './local-context.ts';
import type { NativeProviderEndpoint } from './wire-shared.ts';

const asking = { fetchImpl: fetch, signal: undefined };
const connectionTo = (baseUrl: string, more: Partial<NativeProviderEndpoint> = {}): NativeProviderEndpoint =>
  ({ kind: 'custom', isConnection: true, baseUrl, resolvedAddresses: ['127.0.0.1'], ...more });

/** A server that knows these paths. It notes what it is asked. */
function serverWith(answers: Readonly<Record<string, () => unknown>>) {
  const asked: string[] = [];
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      const { pathname, search } = new URL(req.url);
      asked.push(`${pathname}${search}`);
      const answer = answers[pathname]?.() ?? 404;
      return typeof answer === 'number' ? new Response(null, { status: answer }) : Response.json(answer);
    },
  });
  return { asked, endpoint: connectionTo(`http://127.0.0.1:${server.port}/v1`), stop: () => server.stop(true) };
}

test('a server that was added by its address is asked as what it turns out to be', async () => {
  let isLoading = true;
  const llamaCpp = serverWith({ '/props': () => (isLoading ? 503 : { default_generation_settings: { n_ctx: 16_384 } }) });
  const ollama = serverWith({
    '/api/show': () => ({ model_info: { 'general.architecture': 'qwen3', 'qwen3.context_length': 40_960 } }),
    '/api/ps': () => ({ models: [{ name: 'small:latest', context_length: 4_096 }] }),
  });
  const other = serverWith({});
  try {
    expect(await localContextOf(llamaCpp.endpoint, 'mine', 'a/b', undefined, asking)).toBeUndefined();
    isLoading = false;
    expect(await localContextOf(llamaCpp.endpoint, 'mine', 'a/b', undefined, asking)).toEqual({ tokens: 16_384 });
    const before = llamaCpp.asked.length;
    await localContextOf(llamaCpp.endpoint, 'mine', 'a/b', undefined, asking);
    expect(llamaCpp.asked.slice(before)).toEqual(['/props?model=a%2Fb']);

    expect(await localContextOf(ollama.endpoint, 'mine', 'small', undefined, asking)).toMatchObject({ tokens: 32_768, isSent: true });
    expect(await localContextOf(ollama.endpoint, 'mine', 'small', 8_000, asking)).toEqual({ tokens: 8_000, isSent: true });

    expect(await localContextOf(other.endpoint, 'mine', 'small', undefined, asking)).toBeUndefined();
    const { length } = other.asked;
    expect(await localContextOf(other.endpoint, 'mine', 'small', undefined, asking)).toBeUndefined();
    expect(other.asked).toHaveLength(length);
  } finally {
    for (const { stop } of [llamaCpp, ollama, other]) void stop();
  }
});

test('only a server at home is asked', () => {
  expect(isOwnServer(connectionTo('http://192.168.1.5:8080/v1', { resolvedAddresses: ['192.168.1.5'] }))).toBe(true);
  expect(isOwnServer(connectionTo('https://proxy.example.com/v1', { resolvedAddresses: ['93.184.216.34'] }))).toBe(false);
  expect(isOwnServer(connectionTo('http://192.168.1.5:8080', { kind: 'anthropic', resolvedAddresses: ['192.168.1.5'] }))).toBe(false);
});
