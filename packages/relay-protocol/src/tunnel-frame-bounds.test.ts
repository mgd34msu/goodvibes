import { describe, expect, test } from 'bun:test';
import {
  DEFAULT_MAX_RELAY_MESSAGE_BYTES,
  DEFAULT_MAX_TUNNEL_MESSAGE_BYTES,
  MAX_RELAY_HANDSHAKE_FRAME_BYTES,
  RELAY_FRAME_OVERHEAD_BYTES,
  RelayTunnelSession,
  base64UrlEncode,
  decodeTunnelMessage,
  encodeTunnelMessage,
  generateRawX25519KeyPair,
  parseRelayControlFrame,
  respondRawX25519RelayHandshake,
  type RelayTunnelSocketPort,
} from './index.ts';

const TEST_RID = 'rid_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

interface FakeSocketController {
  readonly port: RelayTunnelSocketPort;
  readonly sentTexts: string[];
  readonly sentBinaries: Uint8Array[];
  readonly closes: Array<{ readonly code?: number | undefined; readonly reason?: string | undefined }>;
  deliverText(raw: string): void;
  deliverBinary(bytes: Uint8Array): void;
  triggerClose(code?: number, reason?: string): void;
}

function createFakeTunnelSocket(): FakeSocketController {
  const sentTexts: string[] = [];
  const sentBinaries: Uint8Array[] = [];
  const closes: Array<{ readonly code?: number | undefined; readonly reason?: string | undefined }> = [];
  let textCb: ((raw: string) => void) | null = null;
  let binaryCb: ((bytes: Uint8Array) => void) | null = null;
  let closeCb: ((code?: number, reason?: string) => void) | null = null;

  return {
    sentTexts,
    sentBinaries,
    closes,
    deliverText(raw: string): void {
      textCb?.(raw);
    },
    deliverBinary(bytes: Uint8Array): void {
      binaryCb?.(bytes);
    },
    triggerClose(code?: number, reason?: string): void {
      closeCb?.(code, reason);
    },
    port: {
      sendText(data: string): void {
        sentTexts.push(data);
      },
      sendBinary(data: Uint8Array): void {
        sentBinaries.push(data);
      },
      close(code?: number, reason?: string): void {
        closes.push({ code, reason });
        closeCb?.(code, reason);
      },
      onText(cb): void {
        textCb = cb;
      },
      onBinary(cb): void {
        binaryCb = cb;
      },
      onClose(cb): void {
        closeCb = cb;
      },
    },
  };
}

describe('RelayTunnelSession incoming frame, queue, and message bounds', () => {
  test('parseRelayControlFrame fast-rejects oversized strings and decodeTunnelMessage enforces maxBytes', () => {
    const oversizedControl = `{"type":"pong","ts":1,"pad":"${'a'.repeat(512)}"}`;
    expect(parseRelayControlFrame(oversizedControl, 64)).toBeNull();
    expect(parseRelayControlFrame('{"type":"pong","ts":1}', 64)).toEqual({ type: 'pong', ts: 1 });

    const validMsg = encodeTunnelMessage({
      kind: 'response',
      id: 'req-1',
      status: 200,
      headers: { 'content-type': 'text/plain' },
      bodyBase64: base64UrlEncode(new Uint8Array(2048).fill(0x41)),
    });
    expect(() => decodeTunnelMessage(validMsg, 1024)).toThrow(/exceeds maximum/i);
    expect(decodeTunnelMessage(validMsg, DEFAULT_MAX_TUNNEL_MESSAGE_BYTES).kind).toBe('response');
  });

  test('rejects oversized pre-handshake binary frames immediately with 1009 message-too-large', async () => {
    const daemonKeys = generateRawX25519KeyPair();
    const rid = TEST_RID;
    const sock = createFakeTunnelSocket();
    const session = new RelayTunnelSession(sock.port, {
      rendezvousId: rid,
      daemonStaticPub: daemonKeys.rawPublicKey,
      keyAgreement: 'x25519',
      cipherSuite: 'chacha20-poly1305',
    });

    const connectP = session.connect();
    sock.deliverText(JSON.stringify({
      type: 'connected',
      rid,
      pipeId: '0123456789abcdef0123456789abcdef',
      keyAgreement: 'x25519',
      cipherSuite: 'chacha20-poly1305',
    }));

    // Wait for message1 to be sent during handshake init
    await Promise.resolve();
    expect(sock.sentBinaries.length).toBe(1);

    // Untrusted relay injects a forged binary frame larger than MAX_RELAY_HANDSHAKE_FRAME_BYTES (128 B)
    sock.deliverBinary(new Uint8Array(MAX_RELAY_HANDSHAKE_FRAME_BYTES + 1));

    await expect(connectP).rejects.toThrow(/exceeded limit/i);
    expect(sock.closes[0]).toEqual({ code: 1009, reason: 'message-too-large' });
  });

  test('clamps untrusted connected.maxMessageBytes and rejects oversized post-handshake frames before AEAD open', async () => {
    const daemonKeys = generateRawX25519KeyPair();
    const rid = TEST_RID;
    const sock = createFakeTunnelSocket();
    const session = new RelayTunnelSession(sock.port, {
      rendezvousId: rid,
      daemonStaticPub: daemonKeys.rawPublicKey,
      keyAgreement: 'x25519',
      cipherSuite: 'chacha20-poly1305',
      maxIncomingMessageBytes: 8192,
    });

    const connectP = session.connect();
    // Malicious relay advertises an absurd 1 GiB maxMessageBytes in connected
    sock.deliverText(JSON.stringify({
      type: 'connected',
      rid,
      pipeId: 'abcdef0123456789abcdef0123456789',
      maxMessageBytes: 1024 * 1024 * 1024,
      keyAgreement: 'x25519',
      cipherSuite: 'chacha20-poly1305',
    }));
    await Promise.resolve();
    expect(sock.sentBinaries.length).toBe(1);

    const responded = await respondRawX25519RelayHandshake(
      {
        rendezvousId: rid,
        x25519RawPrivateKey: daemonKeys.rawPrivateKey,
        x25519RawPublicKey: daemonKeys.rawPublicKey,
      },
      sock.sentBinaries[0]!,
      'chacha20-poly1305',
    );
    sock.deliverBinary(responded.message2);
    await connectP;
    expect(session.isConnected).toBe(true);

    let openCalled = false;
    const origOpen = session.secureChannel!.open.bind(session.secureChannel!);
    session.secureChannel!.open = async (frame: Uint8Array) => {
      openCalled = true;
      return origOpen(frame);
    };

    // Frame exceeding maxIncomingMessageBytes + RELAY_FRAME_OVERHEAD_BYTES must be rejected in onBinary BEFORE open()
    const oversizedWireFrame = new Uint8Array(8192 + RELAY_FRAME_OVERHEAD_BYTES + 1);
    sock.deliverBinary(oversizedWireFrame);

    expect(sock.closes[0]).toEqual({ code: 1009, reason: 'message-too-large' });
    expect(openCalled).toBe(false);
    expect(session.isConnected).toBe(false);
    responded.channel.close();
  });

  test('enforces maxRecvQueueFrames and maxRecvQueueBytes on binary floods before recvQueue drains', async () => {
    const daemonKeys = generateRawX25519KeyPair();
    const rid = TEST_RID;
    const sock = createFakeTunnelSocket();
    const session = new RelayTunnelSession(sock.port, {
      rendezvousId: rid,
      daemonStaticPub: daemonKeys.rawPublicKey,
      keyAgreement: 'x25519',
      cipherSuite: 'chacha20-poly1305',
      maxRecvQueueFrames: 3,
      maxRecvQueueBytes: 4096,
    });

    const connectP = session.connect();
    sock.deliverText(JSON.stringify({
      type: 'connected',
      rid,
      pipeId: '11112222333344445555666677778888',
      keyAgreement: 'x25519',
      cipherSuite: 'chacha20-poly1305',
    }));
    await Promise.resolve();
    const responded = await respondRawX25519RelayHandshake(
      {
        rendezvousId: rid,
        x25519RawPrivateKey: daemonKeys.rawPrivateKey,
        x25519RawPublicKey: daemonKeys.rawPublicKey,
      },
      sock.sentBinaries[0]!,
      'chacha20-poly1305',
    );
    sock.deliverBinary(responded.message2);
    await connectP;

    // Stall open() so incoming binary frames accumulate in recvQueue
    let releaseFirstOpen!: () => void;
    const firstOpenStall = new Promise<void>((res) => {
      releaseFirstOpen = res;
    });
    const origOpen = session.secureChannel!.open.bind(session.secureChannel!);
    session.secureChannel!.open = async (frame: Uint8Array) => {
      await firstOpenStall;
      return origOpen(frame);
    };

    const f1 = await responded.channel.seal(encodeTunnelMessage({ kind: 'stream-overflow', id: 'x', droppedChunks: 1 }));
    const f2 = await responded.channel.seal(encodeTunnelMessage({ kind: 'stream-overflow', id: 'x', droppedChunks: 1 }));
    const f3 = await responded.channel.seal(encodeTunnelMessage({ kind: 'stream-overflow', id: 'x', droppedChunks: 1 }));
    const f4 = await responded.channel.seal(encodeTunnelMessage({ kind: 'stream-overflow', id: 'x', droppedChunks: 1 }));

    sock.deliverBinary(f1);
    sock.deliverBinary(f2);
    sock.deliverBinary(f3);
    expect(sock.closes).toHaveLength(0);
    // 4th queued frame trips maxRecvQueueFrames = 3 immediately
    sock.deliverBinary(f4);
    expect(sock.closes[0]).toEqual({ code: 1009, reason: 'recv-queue-overflow' });

    releaseFirstOpen();
    responded.channel.close();
  });

  test('rejects non-fragmented decrypted messages exceeding maxIncomingMessageBytes with 1009', async () => {
    const daemonKeys = generateRawX25519KeyPair();
    const rid = TEST_RID;
    const sock = createFakeTunnelSocket();
    // Wire frame limit is maxIncomingMessageBytes + RELAY_FRAME_OVERHEAD_BYTES (4096 + 1024 = 5120),
    // so a 4500-byte plaintext fits under the wire frame cap (5120) while exceeding maxIncomingMessageBytes (4096).
    const session = new RelayTunnelSession(sock.port, {
      rendezvousId: rid,
      daemonStaticPub: daemonKeys.rawPublicKey,
      keyAgreement: 'x25519',
      cipherSuite: 'chacha20-poly1305',
      maxIncomingMessageBytes: 4096,
    });

    const connectP = session.connect();
    sock.deliverText(JSON.stringify({
      type: 'connected',
      rid,
      pipeId: '99998888777766665555444433332222',
      keyAgreement: 'x25519',
      cipherSuite: 'chacha20-poly1305',
    }));
    await Promise.resolve();
    const responded = await respondRawX25519RelayHandshake(
      {
        rendezvousId: rid,
        x25519RawPrivateKey: daemonKeys.rawPrivateKey,
        x25519RawPublicKey: daemonKeys.rawPublicKey,
      },
      sock.sentBinaries[0]!,
      'chacha20-poly1305',
    );
    sock.deliverBinary(responded.message2);
    await connectP;

    const reqP = session.request({ id: 'req-big', method: 'GET', path: '/big' });
    const bigPayload = encodeTunnelMessage({
      kind: 'response',
      id: 'req-big',
      status: 200,
      headers: {},
      bodyBase64: base64UrlEncode(new Uint8Array(3400).fill(0x42)), // ~4534 B base64url JSON > 4096 B
    });
    expect(bigPayload.byteLength).toBeGreaterThan(4096);
    expect(bigPayload.byteLength).toBeLessThan(4096 + RELAY_FRAME_OVERHEAD_BYTES - 32);

    const sealed = await responded.channel.seal(bigPayload);
    sock.deliverBinary(sealed);

    await expect(reqP).rejects.toThrow(/exceeded limit/i);
    expect(sock.closes[0]).toEqual({ code: 1009, reason: 'message-too-large' });
    expect(DEFAULT_MAX_RELAY_MESSAGE_BYTES).toBeGreaterThan(0);
    responded.channel.close();
  });
});
