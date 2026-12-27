import { afterEach, expect, test } from 'bun:test';
import { MultiEnvironmentConnectionPool } from '@goodvibes/client-runtime';
import { DEVICE_REMOVED } from '@goodvibes/contracts/device-removed';
import { forgetAnswers, noteAnswers } from './pooled-machines.ts';
import { askComputers } from './removed-while-closed.ts';

/** Answers as the token says: `removed`, or with that status. */
const computer = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch: (request) => {
    const token = request.headers.get('authorization')?.replace('Bearer ', '') ?? '';
    return token.startsWith('removed')
      ? Response.json({ ok: false, code: DEVICE_REMOVED, serviceId: 'home' }, { status: 401 })
      : Response.json({ ok: false }, { status: Number(token) });
  },
});
const nowhere = 'ws://127.0.0.1:1/ws';

/** @param pairings by connection, the token and where it leads when that isn't the computer */
async function removalsOf(pairings: Readonly<Record<string, { readonly token: string; readonly wsUrl?: string }>>, leadsTo: Readonly<Record<string, string>>) {
  const pool = new MultiEnvironmentConnectionPool();
  const kept = Object.entries(pairings).map(([environmentId, { token, wsUrl = `ws://127.0.0.1:${computer.port}/ws` }]) => ({ environmentId, label: environmentId, token, wsUrl }));
  for (const { environmentId, token, wsUrl } of kept) {
    pool.registerEnvironment({ environmentId, token, routes: [{ kind: 'loopback', url: wsUrl }], powerState: 'online' });
  }
  pool.registerEnvironment({ environmentId: 'shown', routes: [], powerState: 'online' });
  noteAnswers(Object.entries({ shown: 'studio', ...leadsTo }).map(([environmentId, serviceId]) => ({
    environmentId, serviceId, powerState: 'online', routes: [], connection: 'connected', connected: true, activeRoute: null, activeTransport: null,
  })));
  const left: { readonly environmentId: string; readonly serviceId: string | undefined; readonly hasOtherWay: boolean }[] = [];
  await askComputers(pool, kept, () => 'shown', async ({ environmentId, serviceId }, { hasOtherWay }) => { left.push({ environmentId, serviceId, hasOtherWay }); });
  pool.dispose();
  return left;
}

afterEach(() => forgetAnswers());

test('a computer is only left once it says itself that it removed this device', async () => {
  expect(await removalsOf({
    removed: { token: 'removed' },
    signedOut: { token: '401' },
    restricted: { token: '403' },
    needsPasskey: { token: '428' },
    broken: { token: '502' },
    away: { token: 'removed', wsUrl: nowhere },
  }, {})).toEqual([{ environmentId: 'removed', serviceId: 'home', hasOtherWay: false }]);
});

test('what was typed stays while another way leads to the same computer, also one that is away just now', async () => {
  const removed = { token: 'removed' };
  const isKept = async (other: { readonly token: string; readonly wsUrl?: string }): Promise<readonly boolean[]> =>
    (await removalsOf({ removed, other }, { removed: 'home', other: 'home' })).map(({ hasOtherWay }) => hasOtherWay);
  expect(await isKept({ token: '200' })).toEqual([true]);
  expect(await isKept({ token: 'removed', wsUrl: nowhere })).toEqual([true]);
  expect(await isKept({ token: 'removed-too' })).toEqual([false, false]);
});
