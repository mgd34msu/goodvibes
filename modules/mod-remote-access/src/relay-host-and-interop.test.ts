import { describe, expect, test } from 'bun:test';
import {
  completeRawX25519RelayHandshake,
  initiateRawX25519RelayHandshake,
} from '@goodvibes/relay-protocol';
import {
  RelayDaemonRegistration,
  RelayTunnelClient,
  connectRelayWebSocket,
  generateRelayIdentity,
  respondX25519RelayHandshake,
  startRelayServerHost,
} from './index.ts';

const enc = new TextEncoder();
const dec = new TextDecoder();

describe('startRelayServerHost launcher & shared @goodvibes/relay-protocol interoperability', () => {
  test('startRelayServerHost serves /health, registers a daemon, and tunnels E2EE HTTP requests over loopback WebSocket', async () => {
    const readyEvents: Array<{ readonly host: string; readonly port: number; readonly url: string; readonly healthUrl: string }> = [];
    const host = startRelayServerHost({
      host: '127.0.0.1',
      port: 0,
      onReady: (info) => readyEvents.push(info),
    });

    try {
      expect(host.host).toBe('127.0.0.1');
      expect(host.port).toBeGreaterThan(0);
      expect(host.protocolVersion).toBe(1);
      expect(readyEvents).toHaveLength(1);
      expect(readyEvents[0]?.url).toBe(host.url);

      const healthRes = await fetch(host.healthUrl);
      expect(healthRes.status).toBe(200);
      const healthBody = (await healthRes.json()) as { ok: boolean; protocol: number; registeredDaemons: number; activePipes: number };
      expect(healthBody.ok).toBe(true);
      expect(healthBody.protocol).toBe(1);
      expect(healthBody.registeredDaemons).toBe(0);

      const { identity } = await generateRelayIdentity();
      const daemonSock = await connectRelayWebSocket(host.url, { allowLoopback: true });
      let resolveRegistered!: () => void;
      const registeredReady = new Promise<void>((resolve) => { resolveRegistered = resolve; });
      const registration = new RelayDaemonRegistration({
        identity,
        dispatchLocalRequest: async (req) => ({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: enc.encode(JSON.stringify({ ok: true, echoedPath: req.path })),
        }),
        onStateChange: (state) => {
          if (state === 'registered') resolveRegistered();
        },
      });
      registration.connectSocket(daemonSock);
      await registeredReady;
      expect(host.stats().registeredDaemons).toBe(1);

      const clientSock = await connectRelayWebSocket(host.url, { allowLoopback: true });
      const clientTunnel = new RelayTunnelClient(clientSock, {
        rendezvousId: identity.rendezvousId,
        daemonStaticPub: identity.rawPublicKey,
      });
      await clientTunnel.connect();
      expect(host.stats().activePipes).toBe(1);

      const resp = await clientTunnel.request({ method: 'GET', path: '/api/ping-relay' });
      expect(resp.status).toBe(200);
      expect(JSON.parse(dec.decode(resp.body))).toEqual({ ok: true, echoedPath: '/api/ping-relay' });

      clientTunnel.close();
      registration.stop();
    } finally {
      host.stop();
    }
  });

  test('pure browser-safe @goodvibes/relay-protocol X25519 handshake interoperates byte-for-byte with mod-remote-access Node KeyObject responder', async () => {
    const { identity } = await generateRelayIdentity();
    expect(identity.x25519PrivateKey).toBeDefined();
    expect(identity.x25519RawPublicKey).toBeDefined();

    const pending = initiateRawX25519RelayHandshake(
      identity.rendezvousId,
      identity.x25519RawPublicKey!,
      'chacha20-poly1305',
    );
    const { message2, channel: daemonCh } = await respondX25519RelayHandshake(
      {
        rendezvousId: identity.rendezvousId,
        x25519PrivateKey: identity.x25519PrivateKey!,
        x25519RawPublicKey: identity.x25519RawPublicKey!,
      },
      pending.message1,
      'chacha20-poly1305',
    );
    const clientCh = await completeRawX25519RelayHandshake(pending, message2);

    expect(clientCh.transcriptHash).toEqual(daemonCh.transcriptHash);
    expect(clientCh.verificationCode).toEqual(daemonCh.verificationCode);

    const sealed = await clientCh.seal(enc.encode('interop-x25519-chacha20'));
    expect(dec.decode(await daemonCh.open(sealed))).toBe('interop-x25519-chacha20');
    const reply = await daemonCh.seal(enc.encode('interop-daemon-reply'));
    expect(dec.decode(await clientCh.open(reply))).toBe('interop-daemon-reply');

    clientCh.close();
    daemonCh.close();
  });

  test('RelayDaemonRegistration negotiates X25519 + ChaCha20-Poly1305, P-256 + ChaCha20-Poly1305, and X25519 + AES-256-GCM end-to-end with RelayTunnelClient', async () => {
    const host = startRelayServerHost({ host: '127.0.0.1', port: 0 });
    try {
      const { identity } = await generateRelayIdentity();
      expect(identity.x25519PrivateKey).toBeDefined();
      expect(identity.x25519RawPublicKey).toBeDefined();

      const daemonSock = await connectRelayWebSocket(host.url, { allowLoopback: true });
      let resolveRegistered!: () => void;
      const registeredReady = new Promise<void>((resolve) => { resolveRegistered = resolve; });
      const registration = new RelayDaemonRegistration({
        identity,
        dispatchLocalRequest: async (req) => ({
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: enc.encode(JSON.stringify({ ok: true, path: req.path, method: req.method })),
        }),
        onStateChange: (state) => {
          if (state === 'registered') resolveRegistered();
        },
      });
      registration.connectSocket(daemonSock);
      await registeredReady;

      const cases: ReadonlyArray<{
        readonly keyAgreement: 'p256' | 'x25519';
        readonly cipherSuite: 'aes-256-gcm' | 'chacha20-poly1305';
        readonly staticPub: Uint8Array;
        readonly path: string;
      }> = [
        { keyAgreement: 'x25519', cipherSuite: 'chacha20-poly1305', staticPub: identity.x25519RawPublicKey!, path: '/api/x25519-chacha' },
        { keyAgreement: 'p256', cipherSuite: 'chacha20-poly1305', staticPub: identity.rawPublicKey, path: '/api/p256-chacha' },
        { keyAgreement: 'x25519', cipherSuite: 'aes-256-gcm', staticPub: identity.x25519RawPublicKey!, path: '/api/x25519-aes' },
      ];

      for (const c of cases) {
        const clientSock = await connectRelayWebSocket(host.url, { allowLoopback: true });
        const clientTunnel = new RelayTunnelClient(clientSock, {
          rendezvousId: identity.rendezvousId,
          daemonStaticPub: c.staticPub,
          keyAgreement: c.keyAgreement,
          cipherSuite: c.cipherSuite,
        });
        await clientTunnel.connect();
        expect(clientTunnel.secureChannel?.cipherSuite).toBe(c.cipherSuite);
        expect(clientTunnel.verificationCode?.numericCode).toMatch(/^\d{6}$/);

        // Verify both request() and standards fetch() on canonical RelayTunnelClient
        const resp = await clientTunnel.request({ method: 'GET', path: c.path });
        expect(resp.status).toBe(200);
        expect(JSON.parse(dec.decode(resp.body))).toEqual({ ok: true, path: c.path, method: 'GET' });

        const fetchResp = await clientTunnel.fetch(`${c.path}?via=fetch`, { method: 'POST', body: 'ping' });
        expect(fetchResp.status).toBe(200);
        expect(await fetchResp.json()).toEqual({ ok: true, path: `${c.path}?via=fetch`, method: 'POST' });

        clientTunnel.close();
      }

      registration.stop();
    } finally {
      host.stop();
    }
  });
});
