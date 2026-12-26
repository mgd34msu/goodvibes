import { describe, expect, test } from 'bun:test';
import {
  RELAY_CODE_HEADER,
  decodeTunnelMessage,
  deriveRendezvousId,
  encodeRelayPairingPayloadCore,
  encodeTunnelMessage,
  generateP256EcdhKeyPair,
  respondRelayHandshake,
  type RelaySecureChannel,
} from '@goodvibes/relay-protocol';
import {
  parseRelayPairingPayload,
  redeemPairingCodeOverRelay,
  relayBase64UrlDecode,
  relayBase64UrlEncode,
  type ClientRelaySocket,
} from './index.ts';

function createInMemoryRelaySocketPair(): {
  readonly client: ClientRelaySocket;
  readonly server: ClientRelaySocket;
  readonly isClosed: () => boolean;
} {
  const mkSide = () => {
    const textCbs: Array<(d: string) => void> = [];
    const binCbs: Array<(d: Uint8Array) => void> = [];
    const closeCbs: Array<(c?: number, r?: string) => void> = [];
    let closed = false;
    return {
      textCbs,
      binCbs,
      closeCbs,
      get closed() { return closed; },
      markClosed() { closed = true; },
    };
  };
  const a = mkSide();
  const b = mkSide();

  const wrap = (self: ReturnType<typeof mkSide>, peer: ReturnType<typeof mkSide>): ClientRelaySocket => ({
    sendText(data: string): void {
      if (self.closed) throw new Error('Socket closed');
      queueMicrotask(() => {
        if (!peer.closed) {
          for (const cb of [...peer.textCbs]) cb(data);
        }
      });
    },
    sendBinary(data: Uint8Array): void {
      if (self.closed) throw new Error('Socket closed');
      const copy = new Uint8Array(data);
      queueMicrotask(() => {
        if (!peer.closed) {
          for (const cb of [...peer.binCbs]) cb(copy);
        }
      });
    },
    close(code?: number, reason?: string): void {
      if (!self.closed) {
        self.markClosed();
        queueMicrotask(() => {
          for (const cb of [...self.closeCbs]) cb(code, reason);
        });
      }
      if (!peer.closed) {
        peer.markClosed();
        queueMicrotask(() => {
          for (const cb of [...peer.closeCbs]) cb(code, reason);
        });
      }
    },
    onText(cb): void { self.textCbs.push(cb); },
    onBinary(cb): void { self.binCbs.push(cb); },
    onClose(cb): void { self.closeCbs.push(cb); },
  });

  return {
    client: wrap(a, b),
    server: wrap(b, a),
    isClosed: () => a.closed && b.closed,
  };
}

async function createE2eeRelayPairingPeer(
  handler: (req: {
    readonly method: string;
    readonly path: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly bodyText: string;
  }) => Promise<{ readonly status: number; readonly body: string }>,
) {
  const staticKp = await generateP256EcdhKeyPair();
  const rendezvousId = deriveRendezvousId(staticKp.rawPublicKey);
  const relayCode = 'gvrc_cold_pair_code_1234567890';
  const relayUrl = 'wss://relay.example.test/ws';
  const encodedPairing = encodeRelayPairingPayloadCore({
    p: 1,
    u: relayUrl,
    r: rendezvousId,
    k: relayBase64UrlEncode(staticKp.rawPublicKey),
    c: relayCode,
    l: 'Workstation',
  });

  const receivedRequests: Array<{
    readonly method: string;
    readonly path: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly bodyText: string;
  }> = [];
  const socketClosedFlags: Array<() => boolean> = [];

  const socketFactory = async (_url: string): Promise<ClientRelaySocket> => {
    const pair = createInMemoryRelaySocketPair();
    socketClosedFlags.push(pair.isClosed);

    let channel: RelaySecureChannel | null = null;
    let recvChain = Promise.resolve();

    pair.server.onText((raw) => {
      const parsed = JSON.parse(raw) as { type: string; rid?: string; ts?: number };
      if (parsed.type === 'connect') {
        pair.server.sendText(JSON.stringify({
          type: 'connected',
          rid: parsed.rid ?? rendezvousId,
          pipeId: '0123456789abcdef0123456789abcdef',
        }));
      } else if (parsed.type === 'ping') {
        pair.server.sendText(JSON.stringify({ type: 'pong', ts: parsed.ts ?? 0 }));
      }
    });

    pair.server.onBinary((bytes) => {
      recvChain = recvChain.then(async () => {
        if (!channel) {
          const responded = await respondRelayHandshake(
            {
              rendezvousId,
              ecdhPrivateKey: staticKp.privateKey,
              rawPublicKey: staticKp.rawPublicKey,
            },
            bytes,
            'aes-256-gcm',
          );
          channel = responded.channel;
          pair.server.sendBinary(responded.message2);
          return;
        }
        const plaintext = await channel.open(bytes);
        const msg = decodeTunnelMessage(plaintext);
        if (msg.kind === 'request') {
          const bodyBytes = msg.bodyBase64 ? relayBase64UrlDecode(msg.bodyBase64) : new Uint8Array(0);
          const bodyText = new TextDecoder().decode(bodyBytes);
          const record = {
            method: msg.method,
            path: msg.path,
            headers: msg.headers,
            bodyText,
          };
          receivedRequests.push(record);
          const res = await handler(record);
          const respBytes = encodeTunnelMessage({
            kind: 'response',
            id: msg.id,
            status: res.status,
            headers: { 'content-type': 'application/json' },
            bodyBase64: relayBase64UrlEncode(new TextEncoder().encode(res.body)),
          });
          const sealed = await channel.seal(respBytes);
          pair.server.sendBinary(sealed);
        }
      });
    });

    return pair.client;
  };

  return {
    encodedPairing,
    relayCode,
    relayUrl,
    rendezvousId,
    receivedRequests,
    socketFactory,
    allSocketsClosed: () => socketClosedFlags.length > 0 && socketClosedFlags.every((fn) => fn()),
  };
}

describe('redeemPairingCodeOverRelay', () => {
  test('redeems a one-time pairing code over a live E2EE Noise-NK relay tunnel, validates daemon response, and closes tunnel cleanly', async () => {
    const peer = await createE2eeRelayPairingPeer(async () => ({
      status: 200,
      body: JSON.stringify({
        ok: true,
        bearerToken: 'gvdev_minted_over_relay_123',
        device: {
          id: 'dev_relay001',
          name: 'Field Laptop',
          principalId: 'client-field-1',
          scopes: ['session:read', 'session:write'],
          createdAt: 1_700_000_000_000,
        },
        offers: ['passkey'],
      }),
    }));

    const res = await redeemPairingCodeOverRelay({
      pairing: peer.encodedPairing,
      pairCode: 'GVP-COLD-PAIR-42',
      deviceName: 'Field Laptop',
      principalId: 'client-field-1',
      origin: 'https://goodvibes.example.test',
      socketFactory: peer.socketFactory,
    });

    expect(res.token).toBe('gvdev_minted_over_relay_123');
    expect(res.bearerToken).toBe('gvdev_minted_over_relay_123');
    expect(res.deviceId).toBe('dev_relay001');
    expect(res.deviceName).toBe('Field Laptop');
    expect(res.principalId).toBe('client-field-1');
    expect(res.scopes).toEqual(['session:read', 'session:write']);
    expect(res.offers).toEqual(['passkey']);
    expect(res.pairing.relayUrl).toBe(peer.relayUrl);
    expect(res.pairing.rendezvousId).toBe(peer.rendezvousId);
    expect(res.pairing.relayCode).toBe(peer.relayCode);
    expect(res.tunnel).toBeUndefined();
    expect(peer.allSocketsClosed()).toBe(true);

    expect(peer.receivedRequests.length).toBe(1);
    const sent = peer.receivedRequests[0]!;
    expect(sent.method).toBe('POST');
    expect(sent.path).toBe('/api/pair/redeem');
    expect(sent.headers['content-type']).toBe('application/json');
    expect(sent.headers[RELAY_CODE_HEADER]).toBe(peer.relayCode);
    expect(sent.headers['origin']).toBe('https://goodvibes.example.test');
    expect(JSON.parse(sent.bodyText)).toEqual({
      code: 'GVP-COLD-PAIR-42',
      deviceName: 'Field Laptop',
      principalId: 'client-field-1',
    });
  });

  test('accepts flat { token, deviceId, scopes } response, parsed pairing input, and optional keepTunnelOpen', async () => {
    const peer = await createE2eeRelayPairingPeer(async () => ({
      status: 200,
      body: JSON.stringify({
        token: 'gvdev_flat_token_99',
        deviceId: 'dev_flat_99',
        scopes: ['session:read'],
      }),
    }));

    const parsedPairing = await parseRelayPairingPayload(peer.encodedPairing);
    const res = await redeemPairingCodeOverRelay({
      pairing: parsedPairing,
      pairCode: 'GVP-FLAT-99',
      deviceName: 'Phone',
      socketFactory: peer.socketFactory,
      keepTunnelOpen: true,
    });

    expect(res.token).toBe('gvdev_flat_token_99');
    expect(res.deviceId).toBe('dev_flat_99');
    expect(res.scopes).toEqual(['session:read']);
    expect(res.tunnel).toBeDefined();
    expect(res.tunnel?.isConnected).toBe(true);
    expect(peer.allSocketsClosed()).toBe(false);

    res.tunnel?.close('test-done');
    expect(peer.allSocketsClosed()).toBe(true);
  });

  test('rejects error statuses, invalid response shapes, empty pairCode, and pre-aborted signals while always closing the tunnel', async () => {
    // 1. Daemon 401 pairing failure
    const peer401 = await createE2eeRelayPairingPeer(async () => ({
      status: 401,
      body: JSON.stringify({
        ok: false,
        code: 'PAIRING_FAILED',
        message: 'Pairing code is invalid, expired, or already used',
      }),
    }));
    await expect(
      redeemPairingCodeOverRelay({
        pairing: peer401.encodedPairing,
        pairCode: 'GVP-EXPIRED',
        deviceName: 'Phone',
        socketFactory: peer401.socketFactory,
        keepTunnelOpen: true,
      }),
    ).rejects.toMatchObject({ status: 401, message: expect.stringContaining('This code is wrong, too old or was used already') });
    expect(peer401.allSocketsClosed()).toBe(true);

    // 2. 200 OK missing bearer token / deviceId / scopes
    const peerMissingToken = await createE2eeRelayPairingPeer(async () => ({
      status: 200,
      body: JSON.stringify({ ok: true, deviceId: 'dev_1', scopes: ['session:read'] }),
    }));
    await expect(
      redeemPairingCodeOverRelay({
        pairing: peerMissingToken.encodedPairing,
        pairCode: 'GVP-BAD-SHAPE',
        deviceName: 'Phone',
        socketFactory: peerMissingToken.socketFactory,
      }),
    ).rejects.toThrow(/doesn't understand/);
    expect(peerMissingToken.allSocketsClosed()).toBe(true);

    const peerMissingScopes = await createE2eeRelayPairingPeer(async () => ({
      status: 200,
      body: JSON.stringify({ ok: true, token: 'gvdev_abc', deviceId: 'dev_1' }),
    }));
    await expect(
      redeemPairingCodeOverRelay({
        pairing: peerMissingScopes.encodedPairing,
        pairCode: 'GVP-NO-SCOPES',
        deviceName: 'Phone',
        socketFactory: peerMissingScopes.socketFactory,
      }),
    ).rejects.toThrow(/doesn't understand/);
    expect(peerMissingScopes.allSocketsClosed()).toBe(true);

    // 3. Empty pair code / invalid relay string / pre-aborted signal
    await expect(
      redeemPairingCodeOverRelay({
        pairing: peer401.encodedPairing,
        pairCode: '   ',
        deviceName: 'Phone',
        socketFactory: peer401.socketFactory,
      }),
    ).rejects.toThrow(/Pairing code is required/i);

    await expect(
      redeemPairingCodeOverRelay({
        pairing: 'not-a-gvrelay-payload',
        pairCode: 'GVP-1234',
        deviceName: 'Phone',
      }),
    ).rejects.toThrow();

    const abortCtrl = new AbortController();
    abortCtrl.abort();
    await expect(
      redeemPairingCodeOverRelay({
        pairing: peer401.encodedPairing,
        pairCode: 'GVP-ABORTED',
        deviceName: 'Phone',
        signal: abortCtrl.signal,
        socketFactory: peer401.socketFactory,
      }),
    ).rejects.toThrow(/aborted/i);
  });
});
