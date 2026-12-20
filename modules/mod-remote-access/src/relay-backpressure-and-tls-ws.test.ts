import { createHash, createSign, generateKeyPairSync } from 'node:crypto';
import * as net from 'node:net';
import * as tls from 'node:tls';
import { describe, expect, test } from 'bun:test';
import {
  ChunkedByteBuffer,
  RELAY_PROTOCOL_VERSION,
  RelayDaemonRegistration,
  RelayServer,
  RelayTunnelClient,
  connectRelayWebSocket,
  createMemoryRelaySocketPair,
  encodeDaemonPipeFrame,
  generateRelayIdentity,
  parseRelayControlFrame,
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

/** Generate an ephemeral self-signed ECDSA P-256 X.509v3 cert for 127.0.0.1 at runtime (zero static PEM fixtures). */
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

  // Subject Alternative Name extension: DNS:localhost + IP:127.0.0.1
  const sanValue = derSeq([
    derTag(0x82, Buffer.from('localhost', 'ascii')),
    derTag(0x87, Buffer.from([127, 0, 0, 1])),
  ]);
  const sanExt = derSeq([derOid([0x55, 0x1d, 0x11]), derTag(0x04, sanValue)]);
  const basicConstraintsExt = derSeq([
    derOid([0x55, 0x1d, 0x13]),
    Buffer.from([0x01, 0x01, 0xff]),
    derTag(0x04, derSeq([Buffer.from([0x01, 0x01, 0xff])])),
  ]);
  const extensions = derTag(0xa3, derSeq([basicConstraintsExt, sanExt]));

  const tbs = derSeq([
    derTag(0xa0, derInt(Buffer.from([0x02]))), // v3
    derInt(Buffer.from([0x01])),
    ecdsaWithSha256,
    cnAttr,
    validity,
    cnAttr,
    Buffer.from(spkiDer),
    extensions,
  ]);
  const signer = createSign('sha256');
  signer.update(tbs);
  const sig = signer.sign(privateKey);
  const certDer = derSeq([tbs, ecdsaWithSha256, derBitString(sig)]);
  return { key: keyPem, cert: toPem('CERTIFICATE', certDer) };
}

function makeUnmaskedServerWsFrame(opcode: number, payload: Uint8Array, fin = true): Buffer {
  const len = payload.byteLength;
  const b0 = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
  if (len < 126) {
    return Buffer.concat([Buffer.from([b0, len]), Buffer.from(payload)]);
  }
  if (len <= 0xffff) {
    const hdr = Buffer.allocUnsafe(4);
    hdr[0] = b0;
    hdr[1] = 126;
    hdr.writeUInt16BE(len, 2);
    return Buffer.concat([hdr, Buffer.from(payload)]);
  }
  const hdr = Buffer.allocUnsafe(10);
  hdr[0] = b0;
  hdr[1] = 127;
  hdr.writeUInt32BE(Math.floor(len / 0x1_0000_0000), 2);
  hdr.writeUInt32BE(len >>> 0, 6);
  return Buffer.concat([hdr, Buffer.from(payload)]);
}

async function registerManualDaemon(
  daemonSock: RelaySocket,
  identity: Awaited<ReturnType<typeof generateRelayIdentity>>['identity'],
): Promise<void> {
  let resolveReg!: () => void;
  const registered = new Promise<void>((resolve) => { resolveReg = resolve; });
  daemonSock.onText((raw) => {
    const frame = parseRelayControlFrame(raw);
    if (!frame) return;
    if (frame.type === 'challenge') {
      void signRelayRegisterProof(identity, frame.nonce).then((sig) => {
        daemonSock.sendText(JSON.stringify({
          type: 'prove',
          rid: identity.rendezvousId,
          nonce: frame.nonce,
          sig,
        } satisfies RelayControlFrame));
      });
    } else if (frame.type === 'registered') {
      resolveReg();
    }
  });
  daemonSock.sendText(JSON.stringify({
    type: 'register',
    version: RELAY_PROTOCOL_VERSION,
    rid: identity.rendezvousId,
    pub: identity.publicKeyBase64Url,
  } satisfies RelayControlFrame));
  await registered;
}

describe('mod-remote-access: Cycle 8 hardening (#7, #8, #31, #32, #33, #52, #53)', () => {
  test('#7: default RelayServer forwards full maxMessageBytes frames and prevents unauthenticated/burst cross-pipe eviction', async () => {
    const { identity } = await generateRelayIdentity();

    // Part A: Full 4 MiB maxMessageBytes frame is forwarded cleanly on default RelayServer (no self-contradicting softBinaryLimit)
    const defaultSrv = new RelayServer();
    const d1 = createMemoryRelaySocketPair('10.0.0.1');
    const c1 = createMemoryRelaySocketPair('10.0.0.2');
    defaultSrv.attach(d1.right);
    await registerManualDaemon(d1.left, identity);
    defaultSrv.attach(c1.right);

    let c1PipeId = '';
    let c1Closed = false;
    c1.left.onText((raw) => {
      const f = parseRelayControlFrame(raw);
      if (f?.type === 'connected') c1PipeId = f.pipeId;
    });
    c1.left.onClose(() => { c1Closed = true; });
    c1.left.sendText(JSON.stringify({ type: 'connect', version: RELAY_PROTOCOL_VERSION, rid: identity.rendezvousId } satisfies RelayControlFrame));
    expect(c1PipeId).toHaveLength(32);

    const forwardedSizes: number[] = [];
    d1.left.onBinary((frame) => { forwardedSizes.push(frame.byteLength); });
    // Handshake first frame (<= 128B), daemon handshake reply, then full default maxMessageBytes (4 MiB) frame
    c1.left.sendBinary(new Uint8Array(32));
    d1.left.sendBinary(encodeDaemonPipeFrame(c1PipeId, new Uint8Array(32)));
    c1.left.sendBinary(new Uint8Array(4 * 1024 * 1024));
    expect(c1Closed).toBe(false);
    expect(forwardedSizes).toEqual([32 + 16, 4 * 1024 * 1024 + 16]);

    // Part B: Higher maxMessageBytes (6 MiB) is NOT clamped below maxMessageBytes
    const bigSrv = new RelayServer({ maxMessageBytes: 6 * 1024 * 1024 });
    const dBig = createMemoryRelaySocketPair('10.0.0.1');
    const cBig = createMemoryRelaySocketPair('10.0.0.2');
    bigSrv.attach(dBig.right);
    await registerManualDaemon(dBig.left, identity);
    bigSrv.attach(cBig.right);
    let cBigPipeId = '';
    let cBigClosed = false;
    cBig.left.onText((raw) => {
      const f = parseRelayControlFrame(raw);
      if (f?.type === 'connected') cBigPipeId = f.pipeId;
    });
    cBig.left.onClose(() => { cBigClosed = true; });
    cBig.left.sendText(JSON.stringify({ type: 'connect', version: RELAY_PROTOCOL_VERSION, rid: identity.rendezvousId } satisfies RelayControlFrame));
    expect(cBigPipeId).toHaveLength(32);
    cBig.left.sendBinary(new Uint8Array(32));
    dBig.left.sendBinary(encodeDaemonPipeFrame(cBigPipeId, new Uint8Array(32)));
    cBig.left.sendBinary(new Uint8Array(6 * 1024 * 1024));
    expect(cBigClosed).toBe(false);

    // Part C: Cross-pipe eviction attack (burst frame & unauthenticated pipe cannot evict established pipe)
    const bpSrv = new RelayServer({
      maxMessageBytes: 256 * 1024,
      backpressureLimit: 320 * 1024, // softBinaryLimit = 320 KiB - 128 KiB = 192 KiB
    });
    const dBp = createMemoryRelaySocketPair('10.0.0.1');
    let daemonBufferedBytes = 0;
    const daemonServerSocket: RelaySocket = {
      remoteAddress: dBp.right.remoteAddress,
      sendText: (t) => dBp.right.sendText(t),
      sendBinary: (b) => {
        daemonBufferedBytes += b.byteLength;
        dBp.right.sendBinary(b);
      },
      close: (c, r) => dBp.right.close(c, r),
      onText: (cb) => dBp.right.onText(cb),
      onBinary: (cb) => dBp.right.onBinary(cb),
      onClose: (cb) => dBp.right.onClose(cb),
      getBufferedAmount: () => daemonBufferedBytes,
    };
    bpSrv.attach(daemonServerSocket);
    await registerManualDaemon(dBp.left, identity);

    // Legitimate pipe P_good connects, sends handshake + receives daemon reply (hasDaemonBinaryActivity = true), then sends 100 KiB
    const pGood = createMemoryRelaySocketPair('10.0.0.10');
    let pGoodPipeId = '';
    let pGoodClosed = false;
    pGood.left.onText((raw) => {
      const f = parseRelayControlFrame(raw);
      if (f?.type === 'connected') pGoodPipeId = f.pipeId;
    });
    pGood.left.onClose(() => { pGoodClosed = true; });
    bpSrv.attach(pGood.right);
    pGood.left.sendText(JSON.stringify({ type: 'connect', version: RELAY_PROTOCOL_VERSION, rid: identity.rendezvousId } satisfies RelayControlFrame));
    pGood.left.sendBinary(new Uint8Array(32));
    // Daemon replies to P_good (establishing Noise handshake activity)
    dBp.left.sendBinary(encodeDaemonPipeFrame(pGoodPipeId, new Uint8Array(32)));
    pGood.left.sendBinary(new Uint8Array(100 * 1024));
    expect(pGoodClosed).toBe(false);

    // Unauthenticated attacker pipe P_evil connects, sends 17B first frame (no daemon reply),
    // then tries to send a 120 KiB burst frame -> blocked immediately by pre-handshake byte cap!
    const pEvil = createMemoryRelaySocketPair('10.0.0.11');
    let pEvilClosedReason = '';
    pEvil.left.onClose((_code, reason) => { pEvilClosedReason = reason ?? ''; });
    bpSrv.attach(pEvil.right);
    pEvil.left.sendText(JSON.stringify({ type: 'connect', version: RELAY_PROTOCOL_VERSION, rid: identity.rendezvousId } satisfies RelayControlFrame));
    pEvil.left.sendBinary(new Uint8Array(17));
    pEvil.left.sendBinary(new Uint8Array(120 * 1024));
    expect(pEvilClosedReason).toBe('message-too-large');
    expect(pGoodClosed).toBe(false);
    expect(bpSrv.stats().activePipes).toBe(1);

    // Bursting established pipe P_burst pushes daemonBuffered + frameWireBytes > 192 KiB;
    // P_burst (120 KiB > 100 KiB) MUST be evicted with pipe-backpressure (not P_good)!
    const pBurst = createMemoryRelaySocketPair('10.0.0.12');
    let pBurstPipeId = '';
    let pBurstClosedReason = '';
    pBurst.left.onText((raw) => {
      const f = parseRelayControlFrame(raw);
      if (f?.type === 'connected') pBurstPipeId = f.pipeId;
    });
    pBurst.left.onClose((_code, reason) => { pBurstClosedReason = reason ?? ''; });
    bpSrv.attach(pBurst.right);
    pBurst.left.sendText(JSON.stringify({ type: 'connect', version: RELAY_PROTOCOL_VERSION, rid: identity.rendezvousId } satisfies RelayControlFrame));
    pBurst.left.sendBinary(new Uint8Array(32));
    dBp.left.sendBinary(encodeDaemonPipeFrame(pBurstPipeId, new Uint8Array(32)));
    pBurst.left.sendBinary(new Uint8Array(120 * 1024));
    expect(pBurstClosedReason).toBe('pipe-backpressure');
    expect(pGoodClosed).toBe(false);
    expect(bpSrv.stats().activePipes).toBe(1);
  });

  test('#31: per-socket ping rate limiting isolates registered daemons/clients from unauthenticated ping floods and NAT self-eviction', async () => {
    const { identity } = await generateRelayIdentity();
    const sharedIp = '203.0.113.50';
    const srv = new RelayServer({ pingRateLimitPerMin: 5, maxSocketsPerIp: 64, maxPipesPerIp: 32, maxPipesPerIpPerDaemon: 32 });

    // Register daemon from sharedIp
    const daemonPair = createMemoryRelaySocketPair(sharedIp);
    let daemonClosed = false;
    const daemonPongs: number[] = [];
    daemonPair.left.onClose(() => { daemonClosed = true; });
    daemonPair.left.onText((raw) => {
      const f = parseRelayControlFrame(raw);
      if (f?.type === 'pong') daemonPongs.push(f.ts);
    });
    srv.attach(daemonPair.right);
    await registerManualDaemon(daemonPair.left, identity);

    // Unauthenticated socket from the SAME IP floods pings until evicted
    const unauth = createMemoryRelaySocketPair(sharedIp);
    let unauthClosedReason = '';
    unauth.left.onClose((_c, r) => { unauthClosedReason = r ?? ''; });
    srv.attach(unauth.right);
    for (let i = 0; i < 6; i += 1) {
      unauth.left.sendText(JSON.stringify({ type: 'ping', ts: i } satisfies RelayControlFrame));
    }
    expect(unauthClosedReason).toBe('rate-limited');

    // Registered daemon from the SAME IP is completely unaffected and can still send its own 5 pings!
    for (let i = 1; i <= 5; i += 1) {
      daemonPair.left.sendText(JSON.stringify({ type: 'ping', ts: 100 + i } satisfies RelayControlFrame));
    }
    expect(daemonClosed).toBe(false);
    expect(daemonPongs).toEqual([101, 102, 103, 104, 105]);

    // Multiple authenticated client pipes from the SAME IP each get their own independent ping budget
    for (let c = 0; c < 3; c += 1) {
      const cp = createMemoryRelaySocketPair(sharedIp);
      const cpPongs: number[] = [];
      let cpClosed = false;
      cp.left.onText((raw) => {
        const f = parseRelayControlFrame(raw);
        if (f?.type === 'pong') cpPongs.push(f.ts);
      });
      cp.left.onClose(() => { cpClosed = true; });
      srv.attach(cp.right);
      cp.left.sendText(JSON.stringify({ type: 'connect', version: RELAY_PROTOCOL_VERSION, rid: identity.rendezvousId } satisfies RelayControlFrame));
      for (let i = 0; i < 5; i += 1) {
        cp.left.sendText(JSON.stringify({ type: 'ping', ts: i } satisfies RelayControlFrame));
      }
      expect(cpClosed).toBe(false);
      expect(cpPongs).toEqual([0, 1, 2, 3, 4]);
    }
  });

  test('#32: connectRelayWebSocket rejects arbitrary hostnames and malformed IPv6 in options.pinnedAddresses', async () => {
    await expect(
      connectRelayWebSocket('wss://relay.example.com/ws', {
        pinnedAddresses: ['rebind.attacker.example'],
      }),
    ).rejects.toThrow(/IPv4 or IPv6 literal/i);

    await expect(
      connectRelayWebSocket('wss://relay.example.com/ws', {
        pinnedAddresses: ['[1.2.3.4]'],
      }),
    ).rejects.toThrow(/valid IPv4 or IPv6 literal/i);

    await expect(
      connectRelayWebSocket('wss://relay.example.com/ws', {
        pinnedAddresses: ['[::1]'],
      }),
    ).rejects.toThrow(/restricted host/i);

    await expect(
      connectRelayWebSocket('wss://relay.example.com/ws', {
        pinnedAddresses: ['169.254.169.254'],
      }),
    ).rejects.toThrow(/restricted host/i);
  });

  test('#33: RelayDaemonRegistration honors outbound getBufferedAmount/onDrain backpressure so DaemonStreamPump enforces its chunk cap', async () => {
    const { identity } = await generateRelayIdentity();
    const srv = new RelayServer();
    const dPair = createMemoryRelaySocketPair('127.0.0.1');
    const cPair = createMemoryRelaySocketPair('127.0.0.1');

    let simulatedBuffered = 0;
    const drainCbs: Array<() => void> = [];
    let pauseSending = false;
    let resolveBackpressured!: () => void;
    const hitBackpressure = new Promise<void>((resolve) => { resolveBackpressured = resolve; });

    const backpressuredDaemonSock: RelaySocket = {
      remoteAddress: dPair.left.remoteAddress,
      sendText: (t) => dPair.left.sendText(t),
      sendBinary: (b) => {
        if (pauseSending) {
          simulatedBuffered += b.byteLength;
          if (simulatedBuffered >= 64) resolveBackpressured();
        }
        dPair.left.sendBinary(b);
      },
      close: (c, r) => dPair.left.close(c, r),
      onText: (cb) => dPair.left.onText(cb),
      onBinary: (cb) => dPair.left.onBinary(cb),
      onClose: (cb) => dPair.left.onClose(cb),
      getBufferedAmount: () => simulatedBuffered,
      onDrain: (cb) => { drainCbs.push(cb); },
    };

    let releaseProducer!: () => void;
    const producerGate = new Promise<void>((resolve) => { releaseProducer = resolve; });
    const reg = new RelayDaemonRegistration({
      identity,
      maxOutboundBufferedBytes: 64,
      dispatchLocalRequest: async () => ({
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
        streamMaxChunks: 2,
        stream: (async function* () {
          pauseSending = true;
          yield new TextEncoder().encode('chunk-0-trips-buffer');
          await hitBackpressure;
          // While socket is backpressured, enqueue 5 chunks into a maxChunks=2 pump -> overflows!
          for (let i = 1; i <= 5; i += 1) {
            yield new TextEncoder().encode(`chunk-${i}`);
          }
          await producerGate;
        })(),
      }),
    });

    srv.attach(dPair.right);
    srv.attach(cPair.right);
    reg.connectSocket(backpressuredDaemonSock);
    expect(await reg.waitUntilState('registered')).toBe('registered');

    const tunnel = new RelayTunnelClient(cPair.left, {
      rendezvousId: identity.rendezvousId,
      daemonStaticPub: identity.rawPublicKey,
    });
    await tunnel.connect();

    let overflowCount = 0;
    const receivedChunks: string[] = [];
    let resolveDone!: () => void;
    const streamDone = new Promise<void>((resolve) => { resolveDone = resolve; });

    const reqPromise = tunnel.request({
      method: 'GET',
      path: '/events',
      stream: {
        onData: (chunk) => {
          receivedChunks.push(new TextDecoder().decode(chunk));
        },
        onOverflow: (dropped) => {
          overflowCount += dropped;
        },
      },
    }).then(() => resolveDone());

    await hitBackpressure;
    // Allow microtasks for producer to yield chunks 1..5 into DaemonStreamPump while sendQueue waits on drain
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    // Release backpressure & producer
    pauseSending = false;
    simulatedBuffered = 0;
    for (const cb of drainCbs) cb();
    releaseProducer();

    await Promise.all([reqPromise, streamDone]);
    expect(receivedChunks[0]).toBe('chunk-0-trips-buffer');
    expect(overflowCount).toBeGreaterThan(0);

    tunnel.close();
    reg.stop();
  });

  test('#8 & #53: ChunkedByteBuffer is O(N) across slab boundaries; TLS WS rejects zero-length continuation flood and destroys half-open sockets on close', async () => {
    // Part A: ChunkedByteBuffer linear slab-coalescing verification across 10,000 tiny pushes
    const buf = new ChunkedByteBuffer();
    const expected = Buffer.allocUnsafe(10_000);
    for (let i = 0; i < expected.byteLength; i += 1) {
      expected[i] = i & 0xff;
      buf.push(Buffer.from([i & 0xff]));
    }
    expect(buf.byteLength).toBe(10_000);
    expect(buf.peekUInt16BE(0)).toBe(0x0001);
    expect(buf.peekUInt32BE(2)).toBe(0x02030405);
    buf.skip(4);
    expect(buf.byteLength).toBe(9_996);
    const consumed = buf.consume(9_996);
    expect(consumed.equals(expected.subarray(4))).toBe(true);
    expect(buf.byteLength).toBe(0);

    // Part B: Real loopback TLS server testing #8 (zero-length continuation flood -> 1009) and #53 (half-open close destroy)
    const { key, cert } = generateLoopbackSelfSignedCert();
    const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

    let mode: 'flood' | 'half-open' = 'flood';
    let serverSideClosePromise = Promise.resolve();

    const tlsServer = tls.createServer({ key, cert, allowHalfOpen: true }, (sock) => {
      let upgraded = false;
      let reqBuf = '';
      if (mode === 'half-open') {
        serverSideClosePromise = new Promise<void>((resolve) => {
          sock.once('close', () => resolve());
        });
      }
      sock.on('data', (chunk) => {
        if (upgraded) return;
        reqBuf += chunk.toString('latin1');
        const idx = reqBuf.indexOf('\r\n\r\n');
        if (idx === -1) return;
        upgraded = true;
        const keyMatch = /Sec-WebSocket-Key:\s*([^\r\n]+)/i.exec(reqBuf);
        const accept = createHash('sha1').update(`${keyMatch?.[1]?.trim() ?? ''}${WS_GUID}`).digest('base64');
        sock.write(
          'HTTP/1.1 101 Switching Protocols\r\n'
          + 'Upgrade: websocket\r\n'
          + 'Connection: Upgrade\r\n'
          + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
        );
        if (mode === 'flood') {
          // Send initial 0-byte non-FIN text frame followed by 1,025 zero-length continuation frames
          const parts: Buffer[] = [makeUnmaskedServerWsFrame(0x1, new Uint8Array(0), false)];
          for (let i = 0; i < 1_025; i += 1) {
            parts.push(makeUnmaskedServerWsFrame(0x0, new Uint8Array(0), false));
          }
          sock.write(Buffer.concat(parts));
        }
      });
    });

    await new Promise<void>((resolve) => tlsServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = tlsServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      // #8: Zero-length continuation flood triggers immediate 1009 too-many-fragments close
      mode = 'flood';
      const floodSock = await connectRelayWebSocket(`wss://localhost:${port}/ws`, {
        allowLoopback: true,
        dnsLookupFn: async () => [{ address: '127.0.0.1', family: 4 }],
        tlsCa: cert,
      });
      const floodClose = await new Promise<{ readonly code?: number | undefined; readonly reason?: string | undefined }>((resolve) => {
        floodSock.onClose((code, reason) => resolve({ code, reason }));
      });
      expect(floodClose.code).toBe(1009);
      expect(floodClose.reason).toBe('too-many-fragments');

      // #53: Unresponsive half-open peer (ignores FIN) is actively destroyed after closeDestroyGraceMs
      mode = 'half-open';
      const halfOpenSock = await connectRelayWebSocket(`wss://localhost:${port}/ws`, {
        allowLoopback: true,
        dnsLookupFn: async () => [{ address: '127.0.0.1', family: 4 }],
        tlsCa: cert,
        closeDestroyGraceMs: 25,
      });
      halfOpenSock.close(1000, 'client-done');
      await serverSideClosePromise;
    } finally {
      tlsServer.close();
    }
  });

  test('#52: connectRelayWebSocket enforces overall connectTimeoutMs deadline with fair per-attempt slicing across candidate IPs', async () => {
    // 1. Bind a silent TCP server on 127.0.0.1 that accepts connections and never sends an HTTP 101 reply
    const hangingSockets: net.Socket[] = [];
    const hangingTcp = net.createServer((sock) => {
      hangingSockets.push(sock);
    });
    await new Promise<void>((resolve) => hangingTcp.listen(0, '127.0.0.1', () => resolve()));
    const addr = hangingTcp.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    // 2. Bind a healthy WebSocket server on [::1] on the same port (fallback candidate)
    let ipv6Ws: ReturnType<typeof Bun.serve<undefined>> | null = null;
    try {
      ipv6Ws = Bun.serve<undefined>({
        hostname: '::1',
        port,
        fetch(req, srv) {
          if (srv.upgrade(req)) return undefined;
          return new Response('Upgrade required', { status: 426 });
        },
        websocket: {
          message() {},
        },
      });
    } catch {
      ipv6Ws = null;
    }

    try {
      if (ipv6Ws) {
        // Attempt 1 (127.0.0.1) hangs -> gets ~half of connectTimeoutMs (150ms) and fails;
        // Attempt 2 (::1) gets the remaining ~150ms and succeeds within the shared overall deadline!
        const startMs = Date.now();
        const sock = await connectRelayWebSocket(`ws://localhost:${port}/ws`, {
          allowLoopback: true,
          dnsLookupFn: async () => [
            { address: '127.0.0.1', family: 4 },
            { address: '::1', family: 6 },
          ],
          connectTimeoutMs: 300,
        });
        const elapsedMs = Date.now() - startMs;
        sock.close(1000, 'done');
        expect(elapsedMs).toBeLessThan(1_000);
      } else {
        // IPv6 loopback unavailable: verify duplicate loopback entries are deduplicated and bounded by connectTimeoutMs
        const startMs = Date.now();
        await expect(
          connectRelayWebSocket(`ws://localhost:${port}/ws`, {
            allowLoopback: true,
            dnsLookupFn: async () => Array.from({ length: 12 }, () => ({ address: '127.0.0.1', family: 4 as const })),
            connectTimeoutMs: 150,
          }),
        ).rejects.toThrow(/timed out/i);
        const elapsedMs = Date.now() - startMs;
        expect(elapsedMs).toBeLessThan(800);
      }
    } finally {
      ipv6Ws?.stop(true);
      for (const s of hangingSockets) s.destroy();
      hangingTcp.close();
    }
  });
});
