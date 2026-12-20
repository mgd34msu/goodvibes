import {
  CLIENT_RELAY_CODE_HEADER,
  DefaultRelayTunnelDialer,
  parseRelayPairingPayload,
  validateClientRelayUrl,
  type ClientRelaySocket,
  type ParsedRelayPairingPayload,
  type RelayCipherSuite,
  type RelayKeyAgreement,
  type RelayTunnelConnection,
  type RelayTunnelDialer,
} from './relay-client.ts';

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
    throw new Error('Pairing code is required for relayed pairing redemption');
  }
  const cleanDeviceName = opts.deviceName.trim() || 'GoodVibes Client';
  const cleanPrincipalId = (opts.principalId?.trim() || `client-${Date.now().toString(36)}`).slice(0, 120);

  const parsedPairing = typeof opts.pairing === 'string'
    ? await parseRelayPairingPayload(opts.pairing, { allowInsecureWs: opts.allowInsecureWs })
    : opts.pairing;
  validateClientRelayUrl(parsedPairing.relayUrl, { allowInsecureWs: opts.allowInsecureWs });
  const cleanRelayCode = parsedPairing.relayCode.trim();
  if (!cleanRelayCode) {
    throw new Error('Relay pairing payload is missing a relay code');
  }

  if (opts.signal?.aborted) {
    throw new Error('Relayed pairing redemption aborted');
  }

  const timeoutMs = typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
    ? Math.floor(opts.timeoutMs)
    : DEFAULT_RELAY_PAIR_REDEEM_TIMEOUT_MS;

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
    abortCtrl.abort(new Error(`Relayed pairing redemption timed out after ${timeoutMs}ms`));
    tunnel?.close('pairing-timeout');
  }, timeoutMs);

  let succeeded = false;
  try {
    const dialer = opts.dialer ?? new DefaultRelayTunnelDialer();
    tunnel = await dialer.dial(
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
    );

    if (abortCtrl.signal.aborted) {
      throw new Error(
        timedOut
          ? `Relayed pairing redemption timed out after ${timeoutMs}ms`
          : 'Relayed pairing redemption aborted',
      );
    }

    const headers: Record<string, string> = {
      'content-type': 'application/json',
      [CLIENT_RELAY_CODE_HEADER]: cleanRelayCode,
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

    const resp = await tunnel.request({
      method: 'POST',
      path: '/api/pair/redeem',
      headers,
      body: bodyBytes,
    });

    const rawText = resp.body.byteLength > 0 ? new TextDecoder().decode(resp.body) : '';
    let parsedJson: unknown = null;
    if (rawText.trim().length > 0) {
      try {
        parsedJson = JSON.parse(rawText);
      } catch {
        if (resp.status >= 200 && resp.status < 300) {
          throw new Error('Relayed pairing response contained malformed JSON');
        }
      }
    }

    const bodyRecord = isJsonRecord(parsedJson) ? parsedJson : null;
    if (resp.status < 200 || resp.status >= 300) {
      const detail = readTrimmedString(bodyRecord?.['message'])
        ?? readTrimmedString(bodyRecord?.['error'])
        ?? readTrimmedString(bodyRecord?.['code'])
        ?? `HTTP ${resp.status}`;
      throw new Error(`Relayed pairing failed (HTTP ${resp.status}): ${detail}`);
    }

    if (!bodyRecord) {
      throw new Error('Relayed pairing response is missing a JSON object payload');
    }
    if (bodyRecord['ok'] === false) {
      const detail = readTrimmedString(bodyRecord['message'])
        ?? readTrimmedString(bodyRecord['error'])
        ?? 'Pairing redemption rejected';
      throw new Error(`Relayed pairing failed: ${detail}`);
    }

    const deviceRecord = isJsonRecord(bodyRecord['device']) ? bodyRecord['device'] : null;
    const token = readTrimmedString(bodyRecord['bearerToken'])
      ?? readTrimmedString(bodyRecord['token'])
      ?? readTrimmedString(bodyRecord['deviceToken']);
    if (!token) {
      throw new Error('Relayed pairing response is missing minted bearer token');
    }

    const deviceId = readTrimmedString(bodyRecord['deviceId'])
      ?? readTrimmedString(deviceRecord?.['id']);
    if (!deviceId) {
      throw new Error('Relayed pairing response is missing paired deviceId');
    }

    const scopes = readStringArray(bodyRecord['scopes'])
      ?? readStringArray(deviceRecord?.['scopes']);
    if (!scopes) {
      throw new Error('Relayed pairing response is missing valid scopes array');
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
      throw new Error(`Relayed pairing redemption timed out after ${timeoutMs}ms`);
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
