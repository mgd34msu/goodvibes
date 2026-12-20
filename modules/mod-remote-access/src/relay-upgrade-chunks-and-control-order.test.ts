import { createHash, createSign, generateKeyPairSync } from 'node:crypto';
import * as tls from 'node:tls';
import { describe, expect, test } from 'bun:test';
import {
  DEFAULT_MAX_TUNNEL_MESSAGE_BYTES,
  RELAY_PROTOCOL_VERSION,
  RelayServer,
  connectRelayWebSocket,
  createMemoryRelaySocketPair,
  decodeTunnelMessage,
  generateRelayIdentity,
  signRelayRegisterProof,
  type RelayControlFrame,
  type RelaySocket,
} from './index.ts';

function derLen(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len]);
  if (len <= 0xff) return Buffer.from([0x81, len]);
  return Buffer.from([0x82, (len >> 8) & 0xff, len & 0xff]);
}

function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLen(content.byteLength), content]);
}

function derSeq(items: readonly Buffer[]): Buffer {
  return derTag(0x30, Buffer.concat(items));
}

function derOid(bytes: readonly number[]): Buffer {
  return derTag(0x06, Buffer.from(bytes));
}

function derInt(value: Buffer): Buffer {
  const prefixed = (value[0]! & 0x80) !== 0 ? Buffer.concat([Buffer.from([0x00]), value]) : value;
  return derTag(0x02, prefixed);
}

function derBitString(bytes: Buffer): Buffer {
  return derTag(0x03, Buffer.concat([Buffer.from([0x00]), bytes]));
}

function derUtcTime(date: Date): Buffer {
  const pad = (n: number): string => String(n).padStart(2, '0');
  const s =
    `${String(date.getUTCFullYear() % 100).padStart(2, '0')}`
    + `${pad(date.getUTCMonth() + 1)}`
    + `${pad(date.getUTCDate())}`
    + `${pad(date.getUTCHours())}`
    + `${pad(date.getUTCMinutes())}`
    + `${pad(date.getUTCSeconds())}Z`;
  return derTag(0x17, Buffer.from(s, 'ascii'));
}

function toPem(label: string, der: Buffer): string {
  const b64 = der.toString('base64');
  const lines = b64.match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

function generateLoopbackSelfSignedCert(): { readonly key: string; readonly cert: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spkiDer = publicKey.export({ format: 'der', type: 'spki' });
  const keyPem = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();

  const ecdsaWithSha256 = derSeq([derOid([0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02])]);
  const cnAttr = derSeq([
    derTag(0x31, derSeq([derOid([0x55, 0x04, 0x03]), derTag(0x0c, Buffer.from('localhost', 'utf8'))])),
  ]);
  const now = new Date();
  const notBefore = new Date(now.getTime() - 60_000);
  const notAfter = new Date(now.getTime() + 3_600_000);
  const validity = derSeq([derUtcTime(notBefore), derUtcTime(notAfter)]);

  const sanExt = derSeq([
    derOid([0x55, 0x1d, 0x11]),
    derTag(
      0x04,
      derSeq([
        derTag(0x82, Buffer.from('localhost', 'ascii')),
        derTag(0x87, Buffer.from([127, 0, 0, 1])),
      ]),
    ),
  ]);
  const extensions = derTag(0xa3, derSeq([sanExt]));

  const tbs = derSeq([
    derTag(0xa0, derInt(Buffer.from([0x02]))),
    derInt(Buffer.from([0x01, 0x02, 0x03, 0x04])),
    ecdsaWithSha256,
    cnAttr,
    validity,
    cnAttr,
    Buffer.from(spkiDer),
    extensions,
  ]);

  const signer = createSign('sha256');
  signer.update(tbs);
  const sigDer = signer.sign(privateKey);
  const certDer = derSeq([tbs, ecdsaWithSha256, derBitString(sigDer)]);
  return { key: keyPem, cert: toPem('CERTIFICATE', certDer) };
}

function makeUnmaskedServerTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8');
  if (payload.byteLength < 126) {
    return Buffer.concat([Buffer.from([0x81, payload.byteLength]), payload]);
  }
  const hdr = Buffer.alloc(4);
  hdr[0] = 0x81;
  hdr[1] = 126;
  hdr.writeUInt16BE(payload.byteLength, 2);
  return Buffer.concat([hdr, payload]);
}

describe('Relay pinned TLS upgrade chunking and RelayServer control-frame ordering', () => {
  test('connectRelayWebSocket completes pinned TLS upgrade when \\r\\n\\r\\n is split across 3 and 4 chunks', async () => {
    const { key, cert } = generateLoopbackSelfSignedCert();
    const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
    let splitMode: 'three-chunk' | 'four-single-bytes' = 'three-chunk';

    const tlsServer = tls.createServer({ key, cert }, (sock) => {
      sock.setNoDelay(true);
      let upgraded = false;
      let reqBuf = '';
      sock.on('data', (chunk) => {
        if (upgraded) return;
        reqBuf += chunk.toString('latin1');
        if (reqBuf.indexOf('\r\n\r\n') === -1) return;
        upgraded = true;
        const keyMatch = /Sec-WebSocket-Key:\s*([^\r\n]+)/i.exec(reqBuf);
        const accept = createHash('sha1').update(`${keyMatch?.[1]?.trim() ?? ''}${WS_GUID}`).digest('base64');
        const head =
          'HTTP/1.1 101 Switching Protocols\r\n'
          + 'Upgrade: websocket\r\n'
          + 'Connection: Upgrade\r\n'
          + `Sec-WebSocket-Accept: ${accept}`;

        const chunks = splitMode === 'three-chunk'
          ? [Buffer.from(`${head}\r\n`, 'latin1'), Buffer.from('\r', 'latin1'), Buffer.from('\n', 'latin1')]
          : [
              Buffer.from(head, 'latin1'),
              Buffer.from('\r', 'latin1'),
              Buffer.from('\n', 'latin1'),
              Buffer.from('\r', 'latin1'),
              Buffer.from('\n', 'latin1'),
            ];

        // Write each piece on separate event-loop turns so TLS emits distinct records
        const writeNext = (idx: number): void => {
          if (idx >= chunks.length) {
            sock.write(makeUnmaskedServerTextFrame(`ok:${splitMode}`));
            return;
          }
          sock.write(chunks[idx]!, () => {
            setImmediate(() => writeNext(idx + 1));
          });
        };
        writeNext(0);
      });
    });

    await new Promise<void>((resolve) => tlsServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = tlsServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      for (const mode of ['three-chunk', 'four-single-bytes'] as const) {
        splitMode = mode;
        const ws = await connectRelayWebSocket(`wss://localhost:${port}/ws`, {
          allowLoopback: true,
          connectTimeoutMs: 2_000,
          dnsLookupFn: async () => [{ address: '127.0.0.1', family: 4 }],
          tlsCa: cert,
        });
        const greeting = await new Promise<string>((resolve) => {
          ws.onText((txt) => resolve(txt));
        });
        expect(greeting).toBe(`ok:${mode}`);
        ws.close(1000, 'done');
      }
    } finally {
      await new Promise<void>((resolve) => tlsServer.close(() => resolve()));
    }
  });

  test('RelayServer connect flushes daemon.pendingControlFrames before pipe-open, refuses backpressured overtaking, and evicts dead daemon on write error', async () => {
    const { identity } = await generateRelayIdentity();
    const server = new RelayServer({ maxPipesPerDaemon: 1 });

    let daemonTextCb: ((raw: string) => void) | null = null;
    const daemonDrainCbs: Array<() => void> = [];
    let daemonBuffered = 0;
    let rejectDaemonWrites = false;
    const daemonReceived: RelayControlFrame[] = [];
    const daemonCloses: Array<{ readonly code?: number | undefined; readonly reason?: string | undefined }> = [];

    let challengeResolve!: (nonce: string) => void;
    const challengeP = new Promise<string>((res) => { challengeResolve = res; });
    let registeredResolve!: () => void;
    const registeredP = new Promise<void>((res) => { registeredResolve = res; });

    const daemonSock: RelaySocket = {
      remoteAddress: '10.0.0.10',
      sendText: (raw) => {
        if (rejectDaemonWrites) {
          throw new Error('socket-backpressured-or-dead');
        }
        const parsed = JSON.parse(raw) as RelayControlFrame;
        daemonReceived.push(parsed);
        if (parsed.type === 'challenge') challengeResolve(parsed.nonce);
        if (parsed.type === 'registered') registeredResolve();
      },
      sendBinary: () => {},
      close: (code, reason) => { daemonCloses.push({ code, reason }); },
      onText: (cb) => { daemonTextCb = cb; },
      onBinary: () => {},
      onClose: () => {},
      getBufferedAmount: () => daemonBuffered,
      onDrain: (cb) => { daemonDrainCbs.push(cb); },
    };

    server.attach(daemonSock);
    daemonTextCb!(JSON.stringify({
      type: 'register',
      version: RELAY_PROTOCOL_VERSION,
      rid: identity.rendezvousId,
      pub: identity.publicKeyBase64Url,
    }));
    const nonce = await challengeP;
    daemonTextCb!(JSON.stringify({
      type: 'prove',
      rid: identity.rendezvousId,
      nonce,
      sig: await signRelayRegisterProof(identity, nonce),
    }));
    await registeredP;

    // 1. Open pipe 1 (reaches maxPipesPerDaemon = 1)
    const c1 = createMemoryRelaySocketPair('10.0.0.11');
    const c1Frames: RelayControlFrame[] = [];
    c1.left.onText((r) => c1Frames.push(JSON.parse(r) as RelayControlFrame));
    server.attach(c1.right);
    c1.left.sendText(JSON.stringify({ type: 'connect', version: RELAY_PROTOCOL_VERSION, rid: identity.rendezvousId }));
    expect(c1Frames.some((f) => f.type === 'connected')).toBe(true);
    expect(daemonReceived.filter((f) => f.type === 'pipe-open')).toHaveLength(1);

    // 2. Daemon socket becomes backpressured; client 1 closes -> pipe-close queues in pendingControlFrames
    daemonBuffered = 64 * 1024;
    rejectDaemonWrites = true;
    c1.left.close(1000, 'c1-done');
    expect(daemonReceived.filter((f) => f.type === 'pipe-close')).toHaveLength(0);

    // 3. While still backpressured, client 2 sends connect -> MUST NOT overtake queued pipe-close
    const c2 = createMemoryRelaySocketPair('10.0.0.12');
    const c2Frames: RelayControlFrame[] = [];
    c2.left.onText((r) => c2Frames.push(JSON.parse(r) as RelayControlFrame));
    server.attach(c2.right);
    c2.left.sendText(JSON.stringify({ type: 'connect', version: RELAY_PROTOCOL_VERSION, rid: identity.rendezvousId }));
    expect(c2Frames.some((f) => f.type === 'error' && f.code === 'capacity')).toBe(true);
    expect(c2Frames.some((f) => f.type === 'connected')).toBe(false);
    expect(daemonReceived.filter((f) => f.type === 'pipe-open')).toHaveLength(1);

    // 4. Socket becomes writable again BEFORE onDrain fires; client 3 connects -> flush delivers pipe-close STRICTLY BEFORE pipe-open!
    rejectDaemonWrites = false;
    daemonBuffered = 0;
    const c3 = createMemoryRelaySocketPair('10.0.0.13');
    const c3Frames: RelayControlFrame[] = [];
    c3.left.onText((r) => c3Frames.push(JSON.parse(r) as RelayControlFrame));
    server.attach(c3.right);
    c3.left.sendText(JSON.stringify({ type: 'connect', version: RELAY_PROTOCOL_VERSION, rid: identity.rendezvousId }));
    expect(c3Frames.some((f) => f.type === 'connected')).toBe(true);
    const pipeEvents = daemonReceived.filter((f) => f.type === 'pipe-open' || f.type === 'pipe-close').map((f) => f.type);
    expect(pipeEvents).toEqual(['pipe-open', 'pipe-close', 'pipe-open']);

    // Close client 3 so capacity is free again, then make daemon socket DEAD (buffered === 0, sendText throws)
    c3.left.close(1000, 'c3-done');
    for (const cb of daemonDrainCbs) cb();
    rejectDaemonWrites = true;
    daemonBuffered = 0;

    const c4 = createMemoryRelaySocketPair('10.0.0.14');
    const c4Frames: RelayControlFrame[] = [];
    c4.left.onText((r) => c4Frames.push(JSON.parse(r) as RelayControlFrame));
    server.attach(c4.right);
    c4.left.sendText(JSON.stringify({ type: 'connect', version: RELAY_PROTOCOL_VERSION, rid: identity.rendezvousId }));

    expect(c4Frames.some((f) => f.type === 'error' && f.code === 'daemon-offline')).toBe(true);
    expect(server.stats().registeredDaemons).toBe(0);
    expect(server.stats().activePipes).toBe(0);
    expect(daemonCloses[0]).toEqual({ code: 1011, reason: 'daemon-control-delivery-failed' });
  });

  test('decodeTunnelMessage enforces DEFAULT_MAX_TUNNEL_MESSAGE_BYTES cap across non-fragmented daemon/client paths', () => {
    const oversized = new Uint8Array(DEFAULT_MAX_TUNNEL_MESSAGE_BYTES + 1);
    expect(() => decodeTunnelMessage(oversized)).toThrow(/exceeds maximum/i);
  });
});
