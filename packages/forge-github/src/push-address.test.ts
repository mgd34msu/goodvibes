import { expect, test } from 'bun:test';
import { findServer, type PushAddress } from './push-address.ts';

test('a push goes into a private network only where that is allowed, without encryption nowhere else, and never to the metadata service of a cloud', async () => {
  const [HOME, INTERNET, CLOUD] = ['192.168.1.5', '140.82.121.4', '169.254.169.254'];
  const answer = (kind: PushAddress['kind'], mayBePrivate: boolean, ...addresses: string[]): Promise<string> =>
    findServer('origin', kind, 'git.example.com', '3000', {
      mayBePrivate, isByOther: false, dnsLookupFn: async () => addresses.map((address) => ({ address, family: 4 })),
    }).then((found) => found.join(' '), (err: unknown) => String(err));

  expect(await answer('https', false, INTERNET)).toBe(INTERNET);
  expect(await answer('https', false, INTERNET, HOME)).toContain('you don\'t trust this folder');
  expect(await answer('http', false, HOME)).toContain('you don\'t trust this folder');
  expect(await answer('https', true, HOME)).toBe(HOME);
  expect(await answer('http', true, HOME)).toBe(HOME);
  expect(await answer('http', true, HOME, INTERNET)).toContain('is not in your own network');
  for (const kind of ['https', 'http', 'ssh'] as const) expect(await answer(kind, true, HOME, CLOUD)).toContain('GoodVibes never connects there');
});
