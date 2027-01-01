/** Asks a computer that isn't open whether it has removed this device. Only a connection would tell that otherwise. */
import { askWhyRefused, type DeviceRemovedError } from './device-removed.ts';
import { relayDialer } from './relay-client.ts';
import { deriveHttpBaseUrl, type ClientRoute } from './routes.ts';

async function askOver(route: ClientRoute, token: string, signal: AbortSignal): ReturnType<typeof askWhyRefused> {
  if (route.kind !== 'relay') {
    // The token alone says who asks: with a cookie of the page the answer would be for that one
    const ask = (url: string, init: RequestInit): Promise<Response> => fetch(url, { ...init, credentials: 'omit' });
    return askWhyRefused(ask, deriveHttpBaseUrl(route.url, route.httpBaseUrl), token, signal);
  }
  if (!route.relay) throw new Error('This way has no key for the relay.');
  const line = await relayDialer.dial({ ...route.relay, relayUrl: route.url }, signal);
  try {
    return await askWhyRefused((path, init) => line.fetch(path, init), '', token, signal);
  } finally {
    line.close('asked');
  }
}

/** It may still do little there, or need a passkey for what was asked. */
const isLetIn = (status: number): boolean => status < 400 || status === 403 || status === 428;

/**
 * Asks over all ways at once, and the first one that leads there counts. It is one request for each way, and nothing in it
 * can bring up a question for a person.
 * @returns nothing when the computer can't be reached now, or doesn't say it
 */
export async function askIfRemoved(routes: readonly ClientRoute[], token: string): Promise<DeviceRemovedError | 'let-in' | undefined> {
  const answered = new AbortController();
  try {
    return await Promise.any(routes.map(async (route) => {
      const { status, removal } = await askOver(route, token, answered.signal);
      if (removal) return removal;
      if (isLetIn(status)) return 'let-in' as const;
      throw new Error(`HTTP ${status}`);
    }));
  } catch {
    return undefined;
  } finally {
    answered.abort();
  }
}
