import {
  parseRelayPairingPayload,
  relayDialer,
  validateClientRelayUrl,
  type ClientRelaySocket,
  type ParsedRelayPairingPayload,
  type RelayCipherSuite,
  type RelayKeyAgreement,
  type RelayTunnelConnection,
  type RelayTunnelDialer,
} from './relay-client.ts';
import { NotConnectedError, NotReachedError, RELAY_BROKE } from './not-reached.ts';
import { PairingRefusedError, refusedCode, refusedRelayText } from './pairing-refused.ts';
import { RELAY_CODE_HEADER } from '@goodvibes/relay-protocol';

export interface RedeemPairingCodeOverRelayOptions {
  readonly pairing: ParsedRelayPairingPayload | string;
  readonly pairCode: string;
  readonly deviceName: string;
  readonly principalId?: string | undefined;
  readonly origin?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly allowInsecureWs?: boolean | undefined;
  readonly cipherSuite?: RelayCipherSuite | undefined;
  readonly keyAgreement?: RelayKeyAgreement | undefined;
  readonly webSocketImpl?: typeof WebSocket | undefined;
  readonly socketFactory?: ((url: string, signal?: AbortSignal) => Promise<ClientRelaySocket>) | undefined;
  readonly dialer?: RelayTunnelDialer | undefined;
  readonly signal?: AbortSignal | undefined;
  /** Keep the established tunnel open and include it on the result (defaults to false, closing cleanly). */
  readonly keepTunnelOpen?: boolean | undefined;
}

export interface RelayedPairingRedeemResult {
  readonly token: string;
  readonly bearerToken: string;
  readonly deviceId: string;
  readonly deviceName: string;
  readonly principalId: string;
  readonly scopes: readonly string[];
  readonly offers: readonly string[];
  readonly pairing: ParsedRelayPairingPayload;
  readonly tunnel?: RelayTunnelConnection | undefined;
}

const DEFAULT_RELAY_PAIR_REDEEM_TIMEOUT_MS = 15_000;

function isJsonRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readTrimmedString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readStringArray(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') return undefined;
    out.push(item);
  }
  return out;
}

/** The code is used up by then. */
const notUnderstood = (): PairingRefusedError =>
  new PairingRefusedError("This GoodVibes doesn't understand what the other computer answered. The two may have different versions.", 200);

/**
 * Redeem a one-time daemon pairing code over an authenticated E2EE Noise-NK relay tunnel
 * (`POST /api/pair/redeem`) so a cold device with only a `gvrelay1.*` payload and pairing
 * code can mint its device bearer token without direct LAN/Tailnet reachability.
 */
export async function redeemPairingCodeOverRelay(
  opts: RedeemPairingCodeOverRelayOptions,
): Promise<RelayedPairingRedeemResult> {
  const cleanPairCode = opts.pairCode.trim();
  if (!cleanPairCode) {
    throw new Error('A pairing code is required.');
  }
  const cleanDeviceName = opts.deviceName.trim() || 'GoodVibes Client';
  const cleanPrincipalId = (opts.principalId?.trim() || `client-${Date.now().toString(36)}`).slice(0, 120);

  const parsedPairing = typeof opts.pairing === 'string'
    ? await parseRelayPairingPayload(opts.pairing, { allowInsecureWs: opts.allowInsecureWs })
    : opts.pairing;
  validateClientRelayUrl(parsedPairing.relayUrl, { allowInsecureWs: opts.allowInsecureWs });
  const cleanRelayCode = parsedPairing.relayCode.trim();
  if (!cleanRelayCode) {
    throw new Error('This relay code is not whole. Copy it again from the other computer.');
  }

  if (opts.signal?.aborted) {
    throw new Error('Relayed pairing redemption aborted');
  }

  const timeoutMs = typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
    ? Math.floor(opts.timeoutMs)
    : DEFAULT_RELAY_PAIR_REDEEM_TIMEOUT_MS;
  const notAnswered = `The other computer did not answer within ${Math.ceil(timeoutMs / 1000)} seconds. GoodVibes has to run there and use the same relay.`;

  const abortCtrl = new AbortController();
  let tunnel: RelayTunnelConnection | null = null;
  let timedOut = false;

  const onExternalAbort = (): void => {
    abortCtrl.abort(opts.signal?.reason);
    tunnel?.close('pairing-aborted');
  };
  opts.signal?.addEventListener('abort', onExternalAbort, { once: true });

  const timer = setTimeout(() => {
    timedOut = true;
    abortCtrl.abort(new Error(notAnswered));
    tunnel?.close('pairing-timeout');
  }, timeoutMs);

  const overRelay = <T>(work: Promise<T>): Promise<T> => work.catch((err: unknown) => {
    const isNotReached = err instanceof NotReachedError;
    if (opts.signal?.aborted || (err instanceof NotConnectedError && !isNotReached)) throw err;
    throw new Error(`The other computer can't be reached over the relay: ${(isNotReached && err.why) || RELAY_BROKE}.`, { cause: err });
  });
  let succeeded = false;
  try {
    const dialer = opts.dialer ?? relayDialer;
    tunnel = await overRelay(dialer.dial(
      {
        relayUrl: parsedPairing.relayUrl,
        rendezvousId: parsedPairing.rendezvousId,
        daemonStaticPub: parsedPairing.daemonStaticPub,
        relayCode: cleanRelayCode,
        allowInsecureWs: opts.allowInsecureWs,
        cipherSuite: opts.cipherSuite,
        keyAgreement: opts.keyAgreement,
        handshakeTimeoutMs: timeoutMs,
        webSocketImpl: opts.webSocketImpl,
        socketFactory: opts.socketFactory,
      },
      abortCtrl.signal,
    ));

    if (abortCtrl.signal.aborted) {
      throw new Error(timedOut ? notAnswered : 'Relayed pairing redemption aborted');
    }

    const headers: Record<string, string> = {
      'content-type': 'application/json',
      [RELAY_CODE_HEADER]: cleanRelayCode,
    };
    const cleanOrigin = opts.origin?.trim();
    if (cleanOrigin) {
      headers['origin'] = cleanOrigin;
    }

    const bodyBytes = new TextEncoder().encode(
      JSON.stringify({
        code: cleanPairCode,
        deviceName: cleanDeviceName,
        principalId: cleanPrincipalId,
      }),
    );

    const resp = await overRelay(tunnel.request({
      method: 'POST',
      path: '/api/pair/redeem',
      headers,
      body: bodyBytes,
    }));

    const rawText = resp.body.byteLength > 0 ? new TextDecoder().decode(resp.body) : '';
    let parsedJson: unknown = null;
    if (rawText.trim().length > 0) {
      try {
        parsedJson = JSON.parse(rawText);
      } catch {
        if (resp.status >= 200 && resp.status < 300) throw notUnderstood();
      }
    }

    const bodyRecord = isJsonRecord(parsedJson) ? parsedJson : null;
    const said = readTrimmedString(bodyRecord?.['message']) ?? readTrimmedString(bodyRecord?.['error']);
    // It has too much to do or is just ending, so the code wasn't looked at.
    if (resp.status >= 500) throw new Error("GoodVibes on the other computer can't answer right now. Try again in a moment.");
    if (resp.status === 401 && bodyRecord?.['code'] !== 'PAIRING_FAILED') throw refusedRelayText(resp.status);
    if (resp.status < 200 || resp.status >= 300 || bodyRecord?.['ok'] === false) throw refusedCode(resp.status, said);
    if (!bodyRecord) throw notUnderstood();

    const deviceRecord = isJsonRecord(bodyRecord['device']) ? bodyRecord['device'] : null;
    const token = readTrimmedString(bodyRecord['bearerToken'])
      ?? readTrimmedString(bodyRecord['token'])
      ?? readTrimmedString(bodyRecord['deviceToken']);
    if (!token) {
      throw notUnderstood();
    }

    const deviceId = readTrimmedString(bodyRecord['deviceId'])
      ?? readTrimmedString(deviceRecord?.['id']);
    if (!deviceId) {
      throw notUnderstood();
    }

    const scopes = readStringArray(bodyRecord['scopes'])
      ?? readStringArray(deviceRecord?.['scopes']);
    if (!scopes) {
      throw notUnderstood();
    }

    const offers = readStringArray(bodyRecord['offers']) ?? [];
    const resolvedDeviceName = readTrimmedString(deviceRecord?.['name'])
      ?? readTrimmedString(bodyRecord['deviceName'])
      ?? cleanDeviceName;
    const resolvedPrincipalId = readTrimmedString(deviceRecord?.['principalId'])
      ?? readTrimmedString(bodyRecord['principalId'])
      ?? cleanPrincipalId;

    succeeded = true;
    const result: RelayedPairingRedeemResult = {
      token,
      bearerToken: token,
      deviceId,
      deviceName: resolvedDeviceName,
      principalId: resolvedPrincipalId,
      scopes,
      offers,
      pairing: parsedPairing,
      ...(opts.keepTunnelOpen ? { tunnel } : {}),
    };
    return result;
  } catch (err) {
    if (timedOut) {
      throw new Error(notAnswered);
    }
    throw err;
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onExternalAbort);
    if (tunnel && (!succeeded || !opts.keepTunnelOpen)) {
      try {
        tunnel.close(succeeded ? 'pairing-redeemed' : 'pairing-failed');
      } catch {
        /* ignore close errors */
      }
    }
  }
}
