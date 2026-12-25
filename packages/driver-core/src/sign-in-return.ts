/**
 * A sign-in page that leads back to a program on this machine. On another device the browser ends on an
 * address that does not answer there; the user pastes it, and GoodVibes calls it in the browser's place.
 */
import { isThisComputer } from '@goodvibes/contracts';
import { askLocalPort } from './local-port.ts';

const DELIVERY_LIMIT_MS = 10_000;
const MAX_ADDRESS_CHARS = 16_384;

/** Where a sign-in page leads back to. */
export interface SignInReturn {
  readonly origin: string;
  readonly path: string;
  readonly state: string;
}

/** The one value a query has under a name. */
function only(query: URLSearchParams, name: string): string | undefined {
  const values = query.getAll(name);
  return values.length === 1 && values[0] ? values[0] : undefined;
}

/** Nothing when the page does not lead back to this machine, or when its answer could not be told from another's. */
export function signInReturnOf(page: string): SignInReturn | undefined {
  const query = new URL(page).searchParams;
  const redirect = only(query, 'redirect_uri');
  const state = only(query, 'state');
  if (!redirect || !state || !URL.canParse(redirect)) return undefined;
  const { protocol, hostname, port, origin, pathname } = new URL(redirect);
  if (protocol !== 'http:' || !isThisComputer(hostname) || !port) return undefined;
  return { origin, path: pathname, state };
}

/** The pasted address, when it is the answer to this very sign-in. Throws with what is wrong with it. */
export function checkedReturnAddress(expected: SignInReturn, pasted: string): URL {
  const typed = pasted.trim();
  if (typed.length > MAX_ADDRESS_CHARS) throw new Error('That is too long for the address this sign-in ends on.');
  // Some browsers copy an address without its beginning.
  const text = /^[a-z][a-z\d+.-]*:\/\//i.test(typed) ? typed : `http://${typed}`;
  if (/\s/.test(text) || !URL.canParse(text)) throw new Error('That is not an address. Copy the whole line from the address bar of your browser.');
  const address = new URL(text);
  const { origin, pathname, username, password, searchParams: query } = address;
  if (origin !== expected.origin || pathname !== expected.path || username || password || text.includes('#')) {
    throw new Error(`That is not the page this sign-in ends on. Its address begins with ${expected.origin.replace('http://', '')}${expected.path}`);
  }
  if (query.has('state') && only(query, 'state') !== expected.state) {
    throw new Error('That address belongs to another sign-in. Open the page shown here and copy the address you end on.');
  }
  const answers = [...query.getAll('code'), ...query.getAll('error')];
  if (!query.has('state') || answers.length !== 1 || !answers[0]) {
    throw new Error('The answer is missing from that address. Copy it again, from its beginning to its end.');
  }
  return address;
}

/** Calls the address on this machine once, following nothing. False when nobody listens there any more. */
export async function deliverReturn(address: URL, signal: AbortSignal): Promise<boolean> {
  const limit = AbortSignal.any([signal, AbortSignal.timeout(DELIVERY_LIMIT_MS)]);
  const { hostname, host: named, port, pathname, search } = address;
  for (const host of hostname === 'localhost' ? ['127.0.0.1', '::1'] : [hostname.replace(/^\[|\]$/g, '')]) {
    try {
      await askLocalPort(Number(port), { method: 'GET', path: `${pathname}${search}`, host, headers: { Host: named } }, limit);
      return true;
    } catch (err) {
      // The program can take the answer and close the connection without one of its own.
      if (!(err instanceof Error && 'code' in err && err.code === 'ECONNREFUSED')) return true;
    }
  }
  return false;
}
