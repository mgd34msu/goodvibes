import { afterEach, beforeEach, expect, test } from 'bun:test';
import { relayBase64UrlEncode } from '@goodvibes/client-runtime';
import { forgetAllPairings, keepPairing, readPairings, type Pairing } from './relay-pairings.ts';

/** As much of the browser's database as one store needs. */
function databaseOf(kept: Map<IDBValidKey, unknown>) {
  const request = <T>(result: T) => ({ result });
  const store = {
    get: (key: IDBValidKey) => request(kept.get(key)),
    getAll: () => request([...kept.values()]),
    add: (value: unknown, key: IDBValidKey) => { if (!kept.has(key)) kept.set(key, value); return request(key); },
    put: (value: unknown, key: IDBValidKey) => { kept.set(key, value); return request(key); },
    getAllKeys: () => request([...kept.keys()]),
    delete: (key: IDBValidKey) => { kept.delete(key); return request(undefined); },
  };
  return {
    open: () => {
      const opening: { result: unknown; onsuccess?: () => void } = {
        result: {
          close: () => {},
          transaction: () => {
            const transaction: { objectStore: () => typeof store; oncomplete?: () => void } = { objectStore: () => store };
            queueMicrotask(() => transaction.oncomplete?.());
            return transaction;
          },
        },
      };
      queueMicrotask(() => opening.onsuccess?.());
      return opening;
    },
  };
}

const kept = new Map<IDBValidKey, unknown>();
const before = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');

beforeEach(() => {
  kept.clear();
  Object.defineProperty(globalThis, 'indexedDB', { value: databaseOf(kept), configurable: true });
});

afterEach(() => {
  if (before) Object.defineProperty(globalThis, 'indexedDB', before);
  else Reflect.deleteProperty(globalThis, 'indexedDB');
});

test('what signs in to another computer is kept unreadable, comes back whole and is gone after a sign-out', async () => {
  const daemonStaticPub = new Uint8Array(32).fill(7);
  const pairings: readonly Pairing[] = [{
    environmentId: 'relay:relay.example.com:room',
    routeId: 'relay:relay.example.com:room',
    label: 'Work computer',
    token: 'token-of-this-browser',
    relay: {
      relayUrl: 'wss://relay.example.com/ws',
      rendezvousId: 'room',
      daemonStaticPub,
      daemonStaticPubBase64Url: relayBase64UrlEncode(daemonStaticPub),
      relayCode: 'code-of-this-browser',
    },
  }, {
    environmentId: 'direct:http://192.0.2.7:4100',
    label: 'Computer in the study',
    token: 'typed-token-of-this-browser',
    wsUrl: 'ws://192.0.2.7:4100/ws',
  }];
  for (const pairing of pairings) expect(await keepPairing(pairing)).toBe(true);

  const key = [...kept.values()].find((value) => value instanceof CryptoKey);
  expect(key?.extractable).toBe(false);
  const stored = [...kept.values()].filter((value) => value !== key).map((value) => Bun.inspect(value, { depth: 9 })
    + Object.values(value as object).map((part) => part instanceof ArrayBuffer ? Buffer.from(part).toString('latin1') : '').join());
  expect(stored).toHaveLength(2);
  expect(stored.join()).not.toContain('of-this-browser');

  expect(await readPairings()).toEqual(pairings);
  forgetAllPairings();
  expect(await readPairings()).toEqual([]);
  expect(kept.size).toBe(0);
});
