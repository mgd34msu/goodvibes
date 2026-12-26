/** Ends a sign-in in the service, after the client that was signed in with it is wiped. */
import { RELAY_CODE_HEADER } from '@goodvibes/relay-protocol';
import { getBrowserOrigin, hasBrowserWindow, resolveFetchImpl } from './mobile-adapter.ts';
import { relayBase64UrlEncode, relayDialer, type ClientRelayDialOptions, type RelayTunnelDialer } from './relay-client.ts';

/** What a client was signed in with. It is plain data, so that it can be kept until the service has answered. */
export interface SignInToEnd {
  /** The address of the service, empty over a relay. */
  readonly base: string;
  /** Without one the cookie says who it is, which a browser has at the address its page is from. */
  readonly token?: string | undefined;
  /** What the page asks with when a share link opened it. */
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly relay?: Pick<ClientRelayDialOptions, 'relayUrl' | 'rendezvousId' | 'relayCode' | 'cipherSuite' | 'keyAgreement'> & {
    readonly daemonStaticPub: string;
  } | undefined;
}

/** Whether it was made for this device when it was paired. No other device or program has it. */
export const isPairingToken = (token: string | undefined): token is string => token?.startsWith('gvdev_') === true;

/** Whether a cookie of this page is what signs it in there. */
export const isWithCookie = ({ base }: Pick<SignInToEnd, 'base'>): boolean =>
  hasBrowserWindow() && URL.canParse(base) && new URL(base).origin === getBrowserOrigin();

export function relaySignIn(token: string, dial: ClientRelayDialOptions): SignInToEnd {
  const { relayUrl, rendezvousId, relayCode, cipherSuite, keyAgreement, daemonStaticPub } = dial;
  return {
    base: '',
    token,
    relay: {
      relayUrl,
      rendezvousId,
      daemonStaticPub: typeof daemonStaticPub === 'string' ? daemonStaticPub : relayBase64UrlEncode(daemonStaticPub),
      ...(relayCode !== undefined ? { relayCode } : {}),
      ...(cipherSuite !== undefined ? { cipherSuite } : {}),
      ...(keyAgreement !== undefined ? { keyAgreement } : {}),
    },
  };
}

/** What stands between the page and the service answers with these while the service itself is away. */
const isFromService = (status: number): boolean => status < 500 && status !== 429;

/** Answers whether the service has answered. It is to be asked again when it has not. */
export async function endSignIn(
  { base, token, headers, relay }: SignInToEnd,
  { fetchImpl, dialer = relayDialer, signal }: {
    readonly fetchImpl?: typeof fetch | undefined;
    readonly dialer?: RelayTunnelDialer | undefined;
    readonly signal?: AbortSignal | undefined;
  } = {},
): Promise<boolean> {
  const access = { ...headers, ...(token ? { authorization: `Bearer ${token}` } : {}) };
  const askOver = async (route: NonNullable<SignInToEnd['relay']>): Promise<boolean> => {
    const tunnel = await dialer.dial(route, signal);
    try {
      const { status } = await tunnel.request({
        method: 'POST',
        path: '/api/logout',
        headers: { ...access, ...(route.relayCode ? { [RELAY_CODE_HEADER]: route.relayCode } : {}) },
      });
      return isFromService(status);
    } finally {
      tunnel.close('signed-out');
    }
  };
  try {
    // The line ends together with the pairing, mostly before the answer is out. Asked once more, the service says that it
    // knows no such device.
    if (relay) return await askOver(relay).catch(() => askOver(relay));
    const res = await resolveFetchImpl(fetchImpl)(`${base}/api/logout`, {
      method: 'POST',
      headers: access,
      // The cookie can be that of a new sign-in by the time a token is told
      credentials: token ? 'omit' : 'same-origin',
      ...(signal ? { signal } : {}),
    });
    void res.body?.cancel().catch(() => {});
    return isFromService(res.status);
  } catch {
    return false;
  }
}
