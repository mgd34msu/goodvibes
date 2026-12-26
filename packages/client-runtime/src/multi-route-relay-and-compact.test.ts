import { describe, expect, test } from 'bun:test';
import {
  deriveX25519RendezvousId,
  encodeTunnelMessage,
  generateRawX25519KeyPair,
  respondRawX25519RelayHandshake,
  type RelaySecureChannel,
} from '@goodvibes/relay-protocol';
import {
  CLIENT_RELAY_CODE_HEADER,
  CLIENT_RELAY_PAIRING_PREFIX,
  ClientRelayTunnel,
  DEFAULT_DEAD_BACKOFF_MS,
  DEFAULT_FLAKY_COOLDOWN_MS,
  DEFAULT_STREAM_BUDGET_MAX_BYTES,
  DEFAULT_STREAM_BUDGET_MAX_ITEMS,
  GoodVibesClient,
  MultiEnvironmentConnectionPool,
  MultiRouteSelector,
  ROUTE_KIND_RANK,
  StreamBudgetTracker,
  compactWireIds,
  deriveClientRelaySasCode,
  deriveClientRendezvousId,
  expandWireIds,
  getRouteKey,
  measureUtf8Bytes,
  parseRelayPairingPayload,
  raceResumeConnection,
  relayBase64UrlDecode,
  relayBase64UrlEncode,
  type ClientRelaySocket,
  type ClientRoute,
  type RelayTunnelConnection,
  type ResumeRaceTimer,
  type StreamBudgetSnapshot,
} from './index.ts';

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (err: Error) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class FakeResumeTimer implements ResumeRaceTimer {
  readonly scheduled: Array<{ readonly delayMs: number; readonly cb: () => void; cancelled: boolean }> = [];

  schedule(delayMs: number, cb: () => void): () => void {
    const entry = { delayMs, cb, cancelled: false };
    this.scheduled.push(entry);
    return () => {
      entry.cancelled = true;
    };
  }

  fireAll(): number {
    let fired = 0;
    for (const entry of [...this.scheduled]) {
      if (!entry.cancelled) {
        entry.cancelled = true;
        fired += 1;
        entry.cb();
      }
    }
    return fired;
  }
}

class FakeWs {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: FakeWs[] = [];
  static failUrls = new Set<string>();
  static autoOpenUrls = new Set<string>();

  readonly url: string;
  readonly protocolsOrOpts?: unknown;
  readyState = FakeWs.CONNECTING;
  binaryType = 'arraybuffer';
  readonly sent: string[] = [];
  private readonly listeners = new Map<string, Set<(ev: unknown) => void>>();

  constructor(url: string, protocolsOrOpts?: unknown) {
    this.url = url;
    this.protocolsOrOpts = protocolsOrOpts;
    FakeWs.instances.push(this);
    if (FakeWs.failUrls.has(url)) {
      queueMicrotask(() => {
        if (this.readyState !== FakeWs.CLOSED) {
          this.readyState = FakeWs.CLOSED;
          this.emit('error', {});
          this.emit('close', { code: 1006, reason: 'connect-failed' });
        }
      });
    } else if (FakeWs.autoOpenUrls.has(url)) {
      queueMicrotask(() => {
        if (this.readyState === FakeWs.CONNECTING) {
          this.triggerOpen();
        }
      });
    }
  }

  addEventListener(type: string, cb: (ev: unknown) => void, opts?: { readonly once?: boolean }): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    if (opts?.once) {
      const wrapped = (ev: unknown): void => {
        set!.delete(wrapped);
        cb(ev);
      };
      set.add(wrapped);
    } else {
      set.add(cb);
    }
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    if (this.readyState === FakeWs.CLOSED) return;
    this.readyState = FakeWs.CLOSED;
    this.emit('close', { code: 1000, reason: 'closed' });
  }

  triggerOpen(): void {
    this.readyState = FakeWs.OPEN;
    this.emit('open', {});
  }

  emitMessage(payload: unknown): void {
    const raw = typeof payload === 'string' ? payload : JSON.stringify(payload);
    this.emit('message', { data: raw });
  }

  private emit(type: string, ev: unknown): void {
    const set = this.listeners.get(type);
    if (!set) return;
    for (const cb of [...set]) cb(ev);
  }
}

// ─── Pure WebCrypto Daemon Relay Responder for End-to-End E2EE Relay Proofs ──

const enc = new TextEncoder();
const dec = new TextDecoder();

function concatBytes(...parts: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

function toBuf(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function createInMemoryRelaySocketPair(): { readonly client: ClientRelaySocket; readonly server: ClientRelaySocket } {
  const mkSide = () => {
    const textCbs: Array<(d: string) => void> = [];
    const binCbs: Array<(d: Uint8Array) => void> = [];
    const closeCbs: Array<(c?: number, r?: string) => void> = [];
    let closed = false;
    return { textCbs, binCbs, closeCbs, get closed() { return closed; }, markClosed() { closed = true; } };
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

  return { client: wrap(a, b), server: wrap(b, a) };
}

async function createTestDaemonRelayPeer(opts: {
  readonly expectedRelayCode?: string | undefined;
  readonly maxMessageBytes?: number | undefined;
  readonly onRequest: (req: {
    readonly id: string;
    readonly method: string;
    readonly path: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly body: Uint8Array;
    readonly sendEncrypted: (msg: Record<string, unknown>) => Promise<void>;
  }) => Promise<void>;
}) {
  const staticKp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const staticRawPub = new Uint8Array(await crypto.subtle.exportKey('raw', staticKp.publicKey));
  const rendezvousId = await deriveClientRendezvousId(staticRawPub);
  const observedCiphertexts: Uint8Array[] = [];
  let serverTranscriptHash: Uint8Array | null = null;

  const attachServerSocket = (serverSock: ClientRelaySocket): void => {
    let recvKey: CryptoKey | null = null;
    let sendKey: CryptoKey | null = null;
    let transcriptHash: Uint8Array | null = null;
    let sendCounter = 0n;
    let recvCounter = 0n;
    let sendChain = Promise.resolve();
    let recvChain = Promise.resolve();
    const fragState = new Map<string, { total: number; chunks: Uint8Array[] }>();

    const sealRecord = async (plaintext: Uint8Array): Promise<Uint8Array> => {
      const counter = sendCounter++;
      const header = new Uint8Array(8);
      new DataView(header.buffer).setBigUint64(0, counter, false);
      const nonce = new Uint8Array(12);
      nonce.set(enc.encode('d2c\0'), 0);
      new DataView(nonce.buffer).setBigUint64(4, counter, false);
      const aad = concatBytes(transcriptHash!, header);
      const ct = new Uint8Array(await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv: toBuf(nonce), additionalData: toBuf(aad), tagLength: 128 },
        sendKey!,
        toBuf(plaintext),
      ));
      return concatBytes(header, ct);
    };

    const sendEncrypted = (msg: Record<string, unknown>): Promise<void> => {
      const task = sendChain.then(async () => {
        const sealed = await sealRecord(enc.encode(JSON.stringify(msg)));
        observedCiphertexts.push(sealed);
        serverSock.sendBinary(sealed);
      });
      sendChain = task.catch(() => {});
      return task;
    };

    serverSock.onText((raw) => {
      const parsed = JSON.parse(raw) as { type: string; rid?: string; ts?: number };
      if (parsed.type === 'connect') {
        serverSock.sendText(JSON.stringify({
          type: 'connected',
          rid: parsed.rid ?? rendezvousId,
          pipeId: '0123456789abcdef0123456789abcdef',
          ...(opts.maxMessageBytes ? { maxMessageBytes: opts.maxMessageBytes } : {}),
        }));
      } else if (parsed.type === 'ping') {
        serverSock.sendText(JSON.stringify({ type: 'pong', ts: parsed.ts ?? 0 }));
      }
    });

    serverSock.onBinary((bytes) => {
      observedCiphertexts.push(bytes);
      recvChain = recvChain.then(async () => {
        if (!recvKey) {
          // Noise-NK message1 -> respond with message2
          const clientEphPub = await crypto.subtle.importKey('raw', toBuf(bytes), { name: 'ECDH', namedCurve: 'P-256' }, true, []);
          const daemonEph = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
          const daemonEphRaw = new Uint8Array(await crypto.subtle.exportKey('raw', daemonEph.publicKey));
          const [eeBits, seBits] = await Promise.all([
            crypto.subtle.deriveBits({ name: 'ECDH', public: clientEphPub }, daemonEph.privateKey, 256),
            crypto.subtle.deriveBits({ name: 'ECDH', public: clientEphPub }, staticKp.privateKey, 256),
          ]);
          const suiteLabel = enc.encode('gv-relay-e2e/v1/aes-256-gcm');
          transcriptHash = new Uint8Array(await crypto.subtle.digest(
            'SHA-256',
            toBuf(concatBytes(suiteLabel, enc.encode(rendezvousId), bytes, daemonEphRaw, staticRawPub)),
          ));
          serverTranscriptHash = transcriptHash;
          const ikm = concatBytes(new Uint8Array(eeBits), new Uint8Array(seBits));
          const hkdfKey = await crypto.subtle.importKey('raw', toBuf(ikm), 'HKDF', false, ['deriveBits']);
          const block = new Uint8Array(await crypto.subtle.deriveBits(
            { name: 'HKDF', hash: 'SHA-256', salt: toBuf(transcriptHash), info: toBuf(suiteLabel) },
            hkdfKey,
            96 * 8,
          ));
          [recvKey, sendKey] = await Promise.all([
            crypto.subtle.importKey('raw', toBuf(block.subarray(0, 32)), { name: 'AES-GCM' }, false, ['decrypt']),
            crypto.subtle.importKey('raw', toBuf(block.subarray(32, 64)), { name: 'AES-GCM' }, false, ['encrypt']),
          ]);
          const confirmKey = await crypto.subtle.importKey('raw', toBuf(block.subarray(64, 96)), { name: 'AES-GCM' }, false, ['encrypt']);
          const confirmCt = new Uint8Array(await crypto.subtle.encrypt(
            { name: 'AES-GCM', iv: toBuf(new Uint8Array(12)), additionalData: toBuf(transcriptHash), tagLength: 128 },
            confirmKey,
            toBuf(enc.encode('gv-relay-confirm')),
          ));
          serverSock.sendBinary(concatBytes(daemonEphRaw, confirmCt));
          return;
        }

        const header = bytes.subarray(0, 8);
        const counter = new DataView(header.buffer, header.byteOffset, 8).getBigUint64(0, false);
        if (counter !== recvCounter) throw new Error('Out of order');
        recvCounter += 1n;
        const nonce = new Uint8Array(12);
        nonce.set(enc.encode('c2d\0'), 0);
        new DataView(nonce.buffer).setBigUint64(4, counter, false);
        const aad = concatBytes(transcriptHash!, header);
        const pt = new Uint8Array(await crypto.subtle.decrypt(
          { name: 'AES-GCM', iv: toBuf(nonce), additionalData: toBuf(aad), tagLength: 128 },
          recvKey,
          toBuf(bytes.subarray(8)),
        ));
        let msg = JSON.parse(dec.decode(pt)) as Record<string, unknown>;
        if (msg['kind'] === 'fragment') {
          const id = String(msg['id']);
          const total = Number(msg['total']);
          const chunk = relayBase64UrlDecode(String(msg['dataBase64']));
          let st = fragState.get(id);
          if (!st) {
            st = { total, chunks: [] };
            fragState.set(id, st);
          }
          st.chunks.push(chunk);
          if (st.chunks.length < st.total) return;
          fragState.delete(id);
          msg = JSON.parse(dec.decode(concatBytes(...st.chunks))) as Record<string, unknown>;
        }
        if (msg['kind'] !== 'request') return;
        const headers = (msg['headers'] ?? {}) as Record<string, string>;
        if (opts.expectedRelayCode) {
          const presented = Object.entries(headers).find(([k]) => k.toLowerCase() === CLIENT_RELAY_CODE_HEADER)?.[1];
          if (presented !== opts.expectedRelayCode) {
            await sendEncrypted({
              kind: 'response',
              id: msg['id'],
              status: 401,
              headers: { 'content-type': 'application/json' },
              bodyBase64: relayBase64UrlEncode(enc.encode(JSON.stringify({ error: 'Invalid relay code' }))),
            });
            return;
          }
        }
        const body = typeof msg['bodyBase64'] === 'string' ? relayBase64UrlDecode(msg['bodyBase64']) : new Uint8Array(0);
        await opts.onRequest({
          id: String(msg['id']),
          method: String(msg['method']),
          path: String(msg['path']),
          headers,
          body,
          sendEncrypted,
        });
      }).catch(() => {
        serverSock.close(1002, 'server-error');
      });
    });
  };

  return {
    rendezvousId,
    staticRawPub,
    staticPubBase64Url: relayBase64UrlEncode(staticRawPub),
    observedCiphertexts,
    getServerTranscriptHash: () => serverTranscriptHash,
    attachServerSocket,
  };
}

// ─── Tests ───────────────────────────────────────────────────────────────────

describe('6-tier MultiRouteSelector ranking, cooldowns, and multi-environment isolation', () => {
  test('ranks all 6 tiers cleanly, enforces 5m flaky cooldown and 30m dead backoff, and restores on markHealthy', () => {
    let now = 1_000_000;
    const selector = new MultiRouteSelector(undefined, { nowFn: () => now });

    expect(ROUTE_KIND_RANK).toEqual({
      loopback: 0,
      lan: 1,
      tailnet: 2,
      public: 3,
      ssh: 4,
      relay: 5,
    });

    const routes: ClientRoute[] = [
      { id: 'r_relay', kind: 'relay', url: 'wss://relay.example/ws' },
      { id: 'r_ssh', kind: 'ssh', url: 'ws://127.0.0.1:4555/ws' },
      { id: 'r_pub', kind: 'public', url: 'wss://gv.example/ws' },
      { id: 'r_tail', kind: 'tailnet', url: 'wss://box.tail.ts.net/ws' },
      { id: 'r_lan_alt', kind: 'lan', url: 'ws://192.168.1.20:3210/ws' },
      { id: 'r_lan_primary', kind: 'lan', url: 'ws://192.168.1.10:3210/ws', primary: true },
      { id: 'r_loop', kind: 'loopback', url: 'ws://127.0.0.1:3210/ws', primary: true },
    ];
    selector.setRoutes(routes, 'workstation');
    selector.setRoutes([{ id: 'staging_pub', kind: 'public', url: 'wss://staging.example/ws' }], 'staging');

    expect(selector.listOrderedCandidates({ environmentId: 'workstation' }).map((r) => r.id)).toEqual([
      'r_loop',
      'r_lan_primary',
      'r_lan_alt',
      'r_tail',
      'r_pub',
      'r_ssh',
      'r_relay',
    ]);
    expect(selector.selectBestRoute('workstation')?.id).toBe('r_loop');
    expect(selector.selectBestRoute('staging')?.id).toBe('staging_pub');

    // First failure -> flaky with 5m cooldown
    const h1 = selector.markFailed('r_loop', { reason: 'ECONNREFUSED', environmentId: 'workstation' });
    expect(h1?.status).toBe('flaky');
    expect(h1?.cooldownUntil).toBe(now + DEFAULT_FLAKY_COOLDOWN_MS);
    expect(h1?.inCooldown).toBe(true);
    expect(selector.selectBestRoute('workstation')?.id).toBe('r_lan_primary');
    expect(selector.listOrderedCandidates({ environmentId: 'workstation' }).some((r) => r.id === 'r_loop')).toBe(false);

    // Advance 4m59s -> still in flaky cooldown
    now += DEFAULT_FLAKY_COOLDOWN_MS - 1_000;
    expect(selector.getRouteHealth('r_loop', 'workstation')?.inCooldown).toBe(true);
    expect(selector.selectBestRoute('workstation')?.id).toBe('r_lan_primary');

    // Advance past 5m -> cooldown expires (eligible again, ranked after healthy routes until proven healthy)
    now += 1_000;
    expect(selector.getRouteHealth('r_loop', 'workstation')?.inCooldown).toBe(false);
    expect(selector.listOrderedCandidates({ environmentId: 'workstation' }).some((r) => r.id === 'r_loop')).toBe(true);

    // 2 more consecutive failures (total 3) -> dead with 30m backoff
    selector.markFailed('r_loop', { reason: 'timeout', environmentId: 'workstation' });
    const hDead = selector.markFailed('r_loop', { reason: 'reset', environmentId: 'workstation' });
    expect(hDead?.status).toBe('dead');
    expect(hDead?.consecutiveFailures).toBe(3);
    expect(hDead?.cooldownUntil).toBe(now + DEFAULT_DEAD_BACKOFF_MS);

    // Still excluded after 29m, eligible after 30m
    now += DEFAULT_DEAD_BACKOFF_MS - 60_000;
    expect(selector.getRouteHealth('r_loop', 'workstation')?.inCooldown).toBe(true);
    now += 60_000;
    expect(selector.getRouteHealth('r_loop', 'workstation')?.inCooldown).toBe(false);

    // Marking healthy restores tier-0 top priority
    const healthy = selector.markHealthy('r_loop', 'workstation');
    expect(healthy?.status).toBe('healthy');
    expect(healthy?.consecutiveFailures).toBe(0);
    expect(selector.selectBestRoute('workstation')?.id).toBe('r_loop');
  });
});

describe('150ms deterministic resume replacement racing', () => {
  test('keeps existing connection and skips replacement dialers when existing answers before 150ms', async () => {
    const timer = new FakeResumeTimer();
    const probe = createDeferred<{ readonly ok: boolean; readonly connection?: string }>();
    let dialerStarted = false;

    const racePromise = raceResumeConnection<string>(
      () => probe.promise,
      [
        {
          route: { id: 'lan', kind: 'lan', url: 'ws://192.168.1.5:3210/ws' },
          dial: async () => {
            dialerStarted = true;
            return 'lan-conn';
          },
        },
      ],
      { resumeReplacementAfterMs: 150, timer },
    );

    expect(timer.scheduled).toHaveLength(1);
    expect(timer.scheduled[0]?.delayMs).toBe(150);

    probe.resolve({ ok: true, connection: 'existing-sock' });
    const result = await racePromise;
    expect(result).toEqual({
      source: 'existing',
      connection: 'existing-sock',
      replacementRaceStarted: false,
      cancelledCount: 0,
    });
    expect(timer.scheduled[0]?.cancelled).toBe(true);
    expect(dialerStarted).toBe(false);
  });

  test('races replacement candidates in tier order after 150ms, cancels losers, and disposes late resolvers', async () => {
    const timer = new FakeResumeTimer();
    const existingProbe = createDeferred<{ readonly ok: boolean; readonly connection?: string }>();
    const existingSignals: AbortSignal[] = [];
    const dialOrder: string[] = [];
    const abortedRoutes: string[] = [];
    const disposedConnections: string[] = [];

    const loopbackDef = createDeferred<string>();
    const tailnetDef = createDeferred<string>();
    const relayDef = createDeferred<string>();

    const racePromise = raceResumeConnection<string>(
      (signal) => {
        existingSignals.push(signal);
        return existingProbe.promise;
      },
      [
        // Intentionally out of order to verify strict tier ordering
        {
          route: { id: 'relay', kind: 'relay', url: 'wss://relay.example/ws' },
          dial: (signal) => {
            dialOrder.push('relay');
            signal.addEventListener('abort', () => abortedRoutes.push('relay'));
            return relayDef.promise;
          },
          dispose: (c) => disposedConnections.push(c),
        },
        {
          route: { id: 'loopback', kind: 'loopback', url: 'ws://127.0.0.1:3210/ws' },
          dial: (signal) => {
            dialOrder.push('loopback');
            signal.addEventListener('abort', () => abortedRoutes.push('loopback'));
            return loopbackDef.promise;
          },
          dispose: (c) => disposedConnections.push(c),
        },
        {
          route: { id: 'tailnet', kind: 'tailnet', url: 'wss://box.ts.net/ws' },
          dial: (signal) => {
            dialOrder.push('tailnet');
            signal.addEventListener('abort', () => abortedRoutes.push('tailnet'));
            return tailnetDef.promise;
          },
          dispose: (c) => disposedConnections.push(c),
        },
      ],
      { resumeReplacementAfterMs: 150, timer },
    );

    // Before 150ms timer fires, no replacements have been dialed
    expect(dialOrder).toEqual([]);

    // Fire 150ms timer -> replacements launch in strict tier order
    expect(timer.fireAll()).toBe(1);
    expect(dialOrder).toEqual(['loopback', 'tailnet', 'relay']);

    // Tailnet wins first!
    tailnetDef.resolve('tailnet-conn');
    const result = await racePromise;

    expect(result.source).toBe('replacement');
    expect(result.connection).toBe('tailnet-conn');
    expect(result.route?.id).toBe('tailnet');
    expect(result.replacementRaceStarted).toBe(true);
    expect(result.cancelledCount).toBe(3); // existing probe + loopback + relay
    expect(existingSignals[0]?.aborted).toBe(true);
    expect(abortedRoutes.sort()).toEqual(['loopback', 'relay']);

    // Late-resolving losers must be cleanly disposed (no leaked sockets)
    loopbackDef.resolve('late-loopback-conn');
    relayDef.resolve('late-relay-conn');
    await Promise.resolve();
    await Promise.resolve();
    expect(disposedConnections.sort()).toEqual(['late-loopback-conn', 'late-relay-conn']);
  });

  test('starts replacement race immediately if existing probe fails before 150ms', async () => {
    const timer = new FakeResumeTimer();
    const result = await raceResumeConnection<string>(
      async () => ({ ok: false }),
      [
        {
          route: { id: 'relay', kind: 'relay', url: 'wss://relay.example/ws' },
          dial: async () => 'relay-fast-win',
        },
      ],
      { resumeReplacementAfterMs: 150, timer },
    );

    expect(result.source).toBe('replacement');
    expect(result.connection).toBe('relay-fast-win');
    expect(timer.scheduled[0]?.cancelled).toBe(true);
  });

  test('does not abort a healthy 250ms existing probe when backup replacement routes fail in 5ms, while still timing out hanging probes at existingProbeTimeoutMs', async () => {
    // (b) Healthy 250ms probe wins after backup replacements reject immediately at 150ms
    const timerHealthy = new FakeResumeTimer();
    const existingHealthy = createDeferred<{ readonly ok: boolean; readonly connection?: string }>();
    let healthyAborted = false;

    const healthyRaceP = raceResumeConnection<string>(
      (signal) => {
        signal.addEventListener('abort', () => { healthyAborted = true; });
        return existingHealthy.promise;
      },
      [
        {
          route: { id: 'lan-down', kind: 'lan', url: 'ws://192.168.1.9:3210/ws' },
          dial: async () => { throw new Error('ECONNREFUSED'); },
        },
        {
          route: { id: 'relay-down', kind: 'relay', url: 'wss://relay.example/ws' },
          dial: async () => { throw new Error('503 Service Unavailable'); },
        },
      ],
      { resumeReplacementAfterMs: 150, existingProbeTimeoutMs: 5000, timer: timerHealthy },
    );

    // Fire 150ms replacement timer -> both backup routes reject fast, remaining 4850ms probe deadline armed
    expect(timerHealthy.fireAll()).toBe(1);
    await Promise.resolve();
    await Promise.resolve();
    expect(healthyAborted).toBe(false);
    expect(timerHealthy.scheduled).toHaveLength(2);
    expect(timerHealthy.scheduled[1]?.delayMs).toBe(4850);
    expect(timerHealthy.scheduled[1]?.cancelled).toBe(false);

    // Existing probe answers at 250ms -> wins and cancels the 4850ms timeout!
    existingHealthy.resolve({ ok: true, connection: 'healthy-250ms-conn' });
    const healthyResult = await healthyRaceP;
    expect(healthyResult).toEqual({
      source: 'existing',
      connection: 'healthy-250ms-conn',
      replacementRaceStarted: true,
      cancelledCount: 0,
    });
    expect(healthyAborted).toBe(false);
    expect(timerHealthy.scheduled[1]?.cancelled).toBe(true);

    // (a) Hanging half-open probe still terminates cleanly when existingProbeTimeoutMs elapses
    const timerHanging = new FakeResumeTimer();
    let hangingAborted = false;
    const hangingRaceP = raceResumeConnection<string>(
      (signal) => new Promise(() => {
        signal.addEventListener('abort', () => { hangingAborted = true; });
      }),
      [
        {
          route: { id: 'lan-down', kind: 'lan', url: 'ws://192.168.1.9:3210/ws' },
          dial: async () => { throw new Error('ECONNREFUSED'); },
        },
      ],
      { resumeReplacementAfterMs: 150, existingProbeTimeoutMs: 5000, timer: timerHanging },
    );

    expect(timerHanging.fireAll()).toBe(1);
    await Promise.resolve();
    await Promise.resolve();
    expect(hangingAborted).toBe(false);

    // Fire remaining 4850ms probe timeout -> aborts hanging probe and rejects cleanly
    expect(timerHanging.fireAll()).toBe(1);
    await expect(hangingRaceP).rejects.toThrow(/timed out after 5000ms/i);
    expect(hangingAborted).toBe(true);
  });
});

describe('ClientRelayTunnel E2EE Noise-NK handshake, pairing codec, and GoodVibesClient multi-route relay failover', () => {
  test('parses gvrelay1 pairing payloads and rejects tampered public key / bad prefix', async () => {
    const kp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    const rawPub = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
    const rid = await deriveClientRendezvousId(rawPub);
    const payload = {
      p: 1,
      u: 'wss://relay.goodvibes.test/ws',
      r: rid,
      k: relayBase64UrlEncode(rawPub),
      c: 'gvrc_test_device_code_01',
      l: 'Home Mac Studio',
    };
    const encoded = `${CLIENT_RELAY_PAIRING_PREFIX}${relayBase64UrlEncode(enc.encode(JSON.stringify(payload)))}`;
    const decoded = await parseRelayPairingPayload(encoded);
    expect(decoded.relayUrl).toBe('wss://relay.goodvibes.test/ws');
    expect(decoded.rendezvousId).toBe(rid);
    expect(decoded.relayCode).toBe('gvrc_test_device_code_01');
    expect(decoded.label).toBe('Home Mac Studio');
    expect(decoded.daemonStaticPub).toEqual(rawPub);

    // Tampered rid fails verification
    const tampered = `${CLIENT_RELAY_PAIRING_PREFIX}${relayBase64UrlEncode(enc.encode(JSON.stringify({ ...payload, r: 'rid_wrong' })))}`;
    await expect(parseRelayPairingPayload(tampered)).rejects.toThrow(/does not match rendezvousId/);
    await expect(parseRelayPairingPayload('invalid.abc')).rejects.toThrow(/Invalid relay pairing prefix/);
  });

  test('completes E2EE Noise-NK handshake, supports fragmented payloads, and fails over GoodVibesClient from dead loopback to relay', async () => {
    FakeWs.instances = [];
    FakeWs.failUrls = new Set(['ws://127.0.0.1:3210/ws']);
    FakeWs.autoOpenUrls = new Set();

    const receivedRequests: Array<{ readonly method: string; readonly path: string; readonly relayCode?: string | undefined; readonly bodyText: string }> = [];
    const relayCode = 'gvrc_phone_secret_99';

    const daemonPeer = await createTestDaemonRelayPeer({
      expectedRelayCode: relayCode,
      maxMessageBytes: 4096, // small frame cap to prove fragmentation/reassembly
      onRequest: async ({ id, method, path, headers, body, sendEncrypted }) => {
        const presentedCode = Object.entries(headers).find(([k]) => k.toLowerCase() === CLIENT_RELAY_CODE_HEADER)?.[1];
        receivedRequests.push({ method, path, relayCode: presentedCode, bodyText: dec.decode(body) });

        if (path.startsWith('/api/events')) {
          await sendEncrypted({
            kind: 'stream-open',
            id,
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          });
          const snap = {
            cursor: 7,
            permissionMode: 'jev-decides',
            defaultDriver: 'native',
            providerDrivers: {},
            drivers: [],
            projects: [],
            sessions: [{
              id: 'sess_relayed',
              projectId: 'proj_1',
              title: 'Relayed Session',
              driverId: 'native',
              status: 'idle',
              activeTurnId: null,
              createdAt: 1,
              updatedAt: 1,
            }],
            approvals: [],
            fleet: [],
            previews: [],
          };
          const sseBytes = enc.encode(`event: snapshot\ndata: ${JSON.stringify(snap)}\n\n`);
          await sendEncrypted({
            kind: 'stream-data',
            id,
            chunkBase64: relayBase64UrlEncode(sseBytes),
          });
          return;
        }

        if (path === '/api/rpc' && method === 'POST') {
          const parsed = JSON.parse(dec.decode(body)) as { method: string; params?: { payload?: string } };
          await sendEncrypted({
            kind: 'response',
            id,
            status: 200,
            headers: { 'content-type': 'application/json' },
            bodyBase64: relayBase64UrlEncode(enc.encode(JSON.stringify({
              ok: true,
              result: { echoedMethod: parsed.method, payloadLen: parsed.params?.payload?.length ?? 0 },
            }))),
          });
        }
      },
    });

    const client = new GoodVibesClient({
      routes: [
        { id: 'direct_loop', kind: 'loopback', url: 'ws://127.0.0.1:3210/ws', primary: true },
        {
          id: 'fallback_relay',
          kind: 'relay',
          url: 'wss://relay.example.test/ws',
          relay: {
            rendezvousId: daemonPeer.rendezvousId,
            daemonStaticPub: daemonPeer.staticPubBase64Url,
            relayCode,
          },
        },
      ],
      relay: {
        socketFactory: async () => {
          const pair = createInMemoryRelaySocketPair();
          daemonPeer.attachServerSocket(pair.server);
          return pair.client;
        },
      },
      webSocketImpl: FakeWs as unknown as typeof WebSocket,
      reconnect: false,
    });

    await client.connect();

    // Automatically failed over from broken loopback to encrypted relay tunnel
    expect(client.getActiveTransport()).toBe('relay');
    expect(client.getActiveRoute()?.id).toBe('fallback_relay');
    expect(client.getRouteSelector().getRouteHealth('direct_loop')?.status).toBe('flaky');
    expect(client.getRouteSelector().getRouteHealth('fallback_relay')?.status).toBe('healthy');

    // SAS verification code matches daemon transcript hash byte-for-byte
    const tunnel = client.getRelayTunnel()!;
    expect(tunnel.isConnected).toBe(true);
    expect(tunnel.transcriptHash).toEqual(daemonPeer.getServerTranscriptHash()!);
    const clientSas = await deriveClientRelaySasCode(tunnel.transcriptHash!);
    const daemonSas = await deriveClientRelaySasCode(daemonPeer.getServerTranscriptHash()!);
    expect(clientSas).toEqual(daemonSas);

    // Relay ping/pong works
    expect(await tunnel.ping(42)).toBe(42);

    // Wait deterministically for the encrypted SSE snapshot over the relay stream (zero sleeps)
    if (client.getState().cursor !== 7) {
      await new Promise<void>((resolve) => {
        const unsub = client.subscribeState((s) => {
          if (s.cursor === 7) {
            unsub();
            resolve();
          }
        });
      });
    }
    expect(client.getState().cursor).toBe(7);
    expect(client.getState().sessions[0]?.id).toBe('sess_relayed');

    // Large RPC payload (> 4096B relay maxMessageBytes) fragments, encrypts, and round-trips transparently!
    const largePayload = 'Z'.repeat(6000);
    const rpcRes = await client.call<{ echoedMethod: string; payloadLen: number }>('test.largeEcho', { payload: largePayload });
    expect(rpcRes).toEqual({ echoedMethod: 'test.largeEcho', payloadLen: 6000 });

    // Verify relay code header was attached and zero plaintext leaked onto wire ciphertexts
    expect(receivedRequests.some((r) => r.path === '/api/rpc' && r.relayCode === relayCode)).toBe(true);
    for (const wireFrame of daemonPeer.observedCiphertexts) {
      expect(dec.decode(wireFrame)).not.toContain('test.largeEcho');
      expect(dec.decode(wireFrame)).not.toContain(relayCode);
    }

    client.disconnect();
  });

  test('rejects tampered Noise-NK message2 when daemon static key does not match', async () => {
    const pair = createInMemoryRelaySocketPair();
    const realPeer = await createTestDaemonRelayPeer({ onRequest: async () => {} });
    const wrongKp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    const wrongPub = new Uint8Array(await crypto.subtle.exportKey('raw', wrongKp.publicKey));
    realPeer.attachServerSocket(pair.server);

    const tunnel = new ClientRelayTunnel(pair.client, {
      rendezvousId: realPeer.rendezvousId,
      daemonStaticPub: wrongPub,
    });
    await expect(tunnel.connect()).rejects.toThrow(/authentication failed/i);
  });
});

describe('StreamBudgetTracker, lossless wire ID compaction, and GoodVibesClient burst overflow resync', () => {
  test('StreamBudgetTracker enforces default 1,000 item count and 8 MiB UTF-8 byte limits cleanly', () => {
    const defaults = new StreamBudgetTracker().snapshot();
    expect(defaults.maxItems).toBe(DEFAULT_STREAM_BUDGET_MAX_ITEMS);
    expect(defaults.maxBytes).toBe(DEFAULT_STREAM_BUDGET_MAX_BYTES);

    // Item-count cap
    const countTracker = new StreamBudgetTracker({ maxItems: 3, maxBytes: 1_000_000 });
    expect(countTracker.push({ a: 1 }).accepted).toBe(true);
    expect(countTracker.push({ a: 2 }).accepted).toBe(true);
    expect(countTracker.push({ a: 3 }).accepted).toBe(true);
    const tripped = countTracker.push({ a: 4 });
    expect(tripped.accepted).toBe(false);
    expect(tripped.overflowed).toBe(true);
    expect(tripped.trippedNow).toBe(true);
    expect(tripped.reason).toBe('max-items');

    // Subsequent pushes stay dropped without re-tripping
    const after = countTracker.push({ a: 5 });
    expect(after.accepted).toBe(false);
    expect(after.trippedNow).toBe(false);
    expect(countTracker.snapshot().droppedItems).toBe(2);

    countTracker.reset();
    expect(countTracker.isOverflowed()).toBe(false);
    expect(countTracker.itemCount).toBe(0);

    // UTF-8 byte cap (multi-byte emoji is 4 UTF-8 bytes each, NOT 2 JS UTF-16 code units!)
    const emojiStr = '🚀'.repeat(10); // 40 UTF-8 bytes
    expect(measureUtf8Bytes(emojiStr)).toBe(40);
    const byteTracker = new StreamBudgetTracker({ maxItems: 100, maxBytes: 70 });
    expect(byteTracker.push(emojiStr).accepted).toBe(true);
    expect(byteTracker.byteCount).toBe(40);
    const byteTrip = byteTracker.push(emojiStr);
    expect(byteTrip.accepted).toBe(false);
    expect(byteTrip.trippedNow).toBe(true);
    expect(byteTrip.reason).toBe('max-bytes');

    // Consume & drain reclaim exact tracked bytes
    byteTracker.reset();
    byteTracker.push('12345'); // 5 bytes
    byteTracker.push('1234567890'); // 10 bytes
    expect(byteTracker.consume(1)).toEqual({ items: 1, bytes: 5 });
    expect(byteTracker.byteCount).toBe(10);
    expect(byteTracker.drain()).toEqual({ items: 1, bytes: 10 });
    expect(byteTracker.byteCount).toBe(0);
  });

  test('compactWireIds / expandWireIds interns repeated id/*Id/*Ids losslessly including edge-case values', () => {
    const original = {
      kind: 'batch',
      sessionId: 'sess_0195a3f1-8b0c-7000-8000-abcdef123456',
      projectId: 'proj_0195a3f1-8b0c-7000-8000-999999999999',
      uniqueId: 'only_once_never_interned',
      dollarLiteralId: '$0',
      doubleDollarId: '$$already',
      numericRecord: { id: 0, label: 'numeric id stays number' },
      relatedSessionIds: [
        'sess_0195a3f1-8b0c-7000-8000-abcdef123456',
        'proj_0195a3f1-8b0c-7000-8000-999999999999',
        '$1',
      ],
      events: [
        {
          id: 'ev_1',
          sessionId: 'sess_0195a3f1-8b0c-7000-8000-abcdef123456',
          turnId: 'turn_0195a3f1-aaaa-bbbb-cccc-111111111111',
          assistantMessageId: 'msg_0195a3f1-dddd-eeee-ffff-222222222222',
        },
        {
          id: 'ev_2',
          sessionId: 'sess_0195a3f1-8b0c-7000-8000-abcdef123456',
          turnId: 'turn_0195a3f1-aaaa-bbbb-cccc-111111111111',
          assistantMessageId: 'msg_0195a3f1-dddd-eeee-ffff-222222222222',
        },
      ],
    };

    const compacted = compactWireIds(original);
    expect(Array.isArray(compacted.$ids)).toBe(true);
    expect(compacted.$ids).toContain('sess_0195a3f1-8b0c-7000-8000-abcdef123456');
    expect(compacted.$ids).toContain('turn_0195a3f1-aaaa-bbbb-cccc-111111111111');
    expect(compacted.$ids).toContain('msg_0195a3f1-dddd-eeee-ffff-222222222222');
    expect(compacted.$ids).not.toContain('only_once_never_interned');
    expect(JSON.stringify(compacted).length).toBeLessThan(JSON.stringify(original).length);

    const expanded = expandWireIds(compacted);
    expect(expanded).toEqual(original);
    expect('$ids' in expanded).toBe(false);
  });

  test('GoodVibesClient expands incoming $ids frames and triggers cursor resync when event burst exceeds StreamBudgetTracker', async () => {
    FakeWs.instances = [];
    FakeWs.failUrls = new Set();
    FakeWs.autoOpenUrls = new Set(['ws://127.0.0.1:4321/ws']);

    const overflows: StreamBudgetSnapshot[] = [];
    const client = new GoodVibesClient({
      wsUrl: 'ws://127.0.0.1:4321/ws',
      webSocketImpl: FakeWs as unknown as typeof WebSocket,
      streamBudget: { maxItems: 2, maxBytes: 4096 },
      onStreamOverflow: (snap) => overflows.push(snap),
      reconnect: false,
    });

    await client.connect();
    const ws = FakeWs.instances[0]!;

    // Deliver a compacted snapshot frame with repeated sessionId/projectId
    const rawSnapFrame = {
      kind: 'snapshot',
      snapshot: {
        cursor: 10,
        permissionMode: 'jev-decides',
        defaultDriver: 'native',
        providerDrivers: {},
        drivers: [],
        projects: [{ id: 'proj_repeat_12345', name: 'Demo', path: '/tmp/demo', createdAt: 1, updatedAt: 1 }],
        sessions: [
          { id: 'sess_repeat_12345', projectId: 'proj_repeat_12345', title: 'S1', driverId: 'native', status: 'idle', activeTurnId: null, createdAt: 1, updatedAt: 1 },
          { id: 'sess_repeat_2', projectId: 'proj_repeat_12345', title: 'S2', driverId: 'native', status: 'idle', activeTurnId: null, createdAt: 1, updatedAt: 1 },
        ],
        approvals: [],
        fleet: [],
        previews: [],
      },
    };
    const compactedSnap = compactWireIds(rawSnapFrame);
    expect(compactedSnap.$ids).toContain('proj_repeat_12345');
    ws.emitMessage(compactedSnap);
    expect(client.getState().sessions.map((s) => s.projectId)).toEqual(['proj_repeat_12345', 'proj_repeat_12345']);

    // Synchronous burst of 3 events exceeds maxItems=2 -> trips overflow and requests cursor=0 resync!
    for (let i = 1; i <= 3; i += 1) {
      ws.emitMessage({
        kind: 'event',
        envelope: {
          seq: 10 + i,
          eventId: `ev_burst_${i}`,
          ts: 10 + i,
          sessionId: 'sess_repeat_12345',
          event: {
            type: 'queue.enqueued',
            item: { id: `q_${i}`, sessionId: 'sess_repeat_12345', content: `item ${i}`, position: i, createdAt: i },
          },
        },
      });
    }

    expect(overflows).toHaveLength(1);
    expect(overflows[0]?.overflowReason).toBe('max-items');
    expect(client.getStreamBudgetSnapshot().overflowed).toBe(true);
    expect(client.getState().cursor).toBe(0);
    // The 3rd burst event was dropped (only 2 applied before overflow)
    expect(client.getState().queuedBySession['sess_repeat_12345']).toHaveLength(2);
    // Client sent a fresh subscribe(sinceSeq: 0) frame to resync
    const sentFrames = ws.sent.map((s) => JSON.parse(s) as { kind: string; sinceSeq?: number });
    expect(sentFrames.some((f) => f.kind === 'subscribe' && f.sinceSeq === 0)).toBe(true);

    // Fresh snapshot clears overflow and restores normal streaming
    ws.emitMessage({
      kind: 'snapshot',
      snapshot: { ...rawSnapFrame.snapshot, cursor: 20 },
    });
    expect(client.getStreamBudgetSnapshot().overflowed).toBe(false);
    expect(client.getState().cursor).toBe(20);

    client.disconnect();
  });

  test('GoodVibesClient.resume() races replacement route after 150ms when existing socket ignores ping', async () => {
    FakeWs.instances = [];
    FakeWs.failUrls = new Set();
    FakeWs.autoOpenUrls = new Set(['ws://127.0.0.1:4401/ws', 'ws://192.168.1.99:4401/ws']);

    const client = new GoodVibesClient({
      routes: [
        { id: 'r_loop', kind: 'loopback', url: 'ws://127.0.0.1:4401/ws', primary: true },
        { id: 'r_lan', kind: 'lan', url: 'ws://192.168.1.99:4401/ws' },
      ],
      webSocketImpl: FakeWs as unknown as typeof WebSocket,
      reconnect: false,
    });
    await client.connect();
    expect(client.getActiveRoute()?.id).toBe('r_loop');

    // Simulate loopback now dead while LAN succeeds
    FakeWs.failUrls.add('ws://127.0.0.1:4401/ws');
    const timer = new FakeResumeTimer();
    const resumePromise = client.resume({ resumeReplacementAfterMs: 150, timer });

    // Existing socket received a ping frame and never responded with pong
    const initialWs = FakeWs.instances[0]!;
    expect(initialWs.sent.some((s) => (JSON.parse(s) as { kind: string }).kind === 'ping')).toBe(true);

    // Fire 150ms timer -> replacement race starts and LAN wins!
    expect(timer.fireAll()).toBe(1);
    const winningRoute = await resumePromise;
    expect(winningRoute?.id).toBe('r_lan');
    expect(client.getActiveRoute()?.id).toBe('r_lan');

    client.disconnect();
  });

  test('StreamBudgetTracker trips overflow across sequential async WS frames (not defeated by queueMicrotask)', async () => {
    FakeWs.instances = [];
    FakeWs.failUrls = new Set();
    FakeWs.autoOpenUrls = new Set(['ws://127.0.0.1:4410/ws']);

    let now = 50_000;
    const overflows: StreamBudgetSnapshot[] = [];
    const client = new GoodVibesClient({
      wsUrl: 'ws://127.0.0.1:4410/ws',
      webSocketImpl: FakeWs as unknown as typeof WebSocket,
      streamBudget: { maxItems: 2, maxBytes: 16_384, windowMs: 1_000, nowFn: () => now },
      onStreamOverflow: (snap) => overflows.push(snap),
      reconnect: false,
    });
    await client.connect();
    const ws = FakeWs.instances[0]!;

    const emitSeq = (seq: number): void => {
      ws.emitMessage({
        kind: 'event',
        envelope: {
          seq,
          eventId: `ev_async_${seq}`,
          ts: now,
          sessionId: 'sess_async',
          event: {
            type: 'queue.enqueued',
            item: { id: `q_${seq}`, sessionId: 'sess_async', content: `async ${seq}`, position: seq, createdAt: seq },
          },
        },
      });
    };

    // Deliver frames across SEPARATE async turns (microtask queues flush between each frame!)
    emitSeq(1);
    await Promise.resolve();
    await Promise.resolve();
    now += 10;
    emitSeq(2);
    await Promise.resolve();
    await Promise.resolve();
    expect(client.getStreamBudgetSnapshot().items).toBe(2);
    expect(overflows).toHaveLength(0);

    // 3rd async frame within the 1,000ms window MUST trip overflow!
    now += 10;
    emitSeq(3);
    expect(overflows).toHaveLength(1);
    expect(overflows[0]?.overflowReason).toBe('max-items');
    expect(client.getStreamBudgetSnapshot().overflowed).toBe(true);

    // Steady traffic after snapshot reset and window expiration does NOT trip overflow
    ws.emitMessage({
      kind: 'snapshot',
      snapshot: {
        cursor: 10,
        permissionMode: 'jev-decides',
        defaultDriver: 'native',
        providerDrivers: {},
        drivers: [],
        projects: [],
        sessions: [],
        approvals: [],
        fleet: [],
        previews: [],
      },
    });
    emitSeq(11);
    emitSeq(12);
    now += 1_500; // advance past 1,000ms rolling window
    emitSeq(13);
    expect(overflows).toHaveLength(1);
    expect(client.getStreamBudgetSnapshot().overflowed).toBe(false);
    expect(client.getStreamBudgetSnapshot().items).toBe(1);

    client.disconnect();
  });

  test('GoodVibesClient.resume() preserves prepareBrowserWsProtocols() ticket auth and attaches error listener', async () => {
    FakeWs.instances = [];
    FakeWs.failUrls = new Set();
    FakeWs.autoOpenUrls = new Set(['ws://127.0.0.1:4420/ws', 'ws://192.168.1.50:4420/ws']);

    const origWindow = (globalThis as { window?: unknown }).window;
    const ticketRequests: string[] = [];
    (globalThis as { window?: unknown }).window = {
      location: { origin: 'https://ui.goodvibes.test' },
    };

    try {
      const fakeFetch: typeof fetch = (async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        ticketRequests.push(url);
        if (url.endsWith('/api/ws-ticket')) {
          return new Response(JSON.stringify({ ok: true, ticket: 'tok_resume_ticket_123' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response('Not Found', { status: 404 });
      }) as unknown as typeof fetch;

      const client = new GoodVibesClient({
        routes: [
          { id: 'r_loop', kind: 'loopback', url: 'ws://127.0.0.1:4420/ws', primary: true },
          { id: 'r_lan', kind: 'lan', url: 'ws://192.168.1.50:4420/ws' },
        ],
        token: 'gv_browser_test_token',
        fetchImpl: fakeFetch,
        webSocketImpl: FakeWs as unknown as typeof WebSocket,
        reconnect: false,
      });

      await client.connect();
      expect(client.getActiveRoute()?.id).toBe('r_loop');

      // Now fail loopback and resume onto LAN
      const countBeforeResume = FakeWs.instances.length;
      FakeWs.failUrls.add('ws://127.0.0.1:4420/ws');
      const timer = new FakeResumeTimer();
      const resumePromise = client.resume({ resumeReplacementAfterMs: 150, timer });
      timer.fireAll();
      const won = await resumePromise;
      expect(won?.id).toBe('r_lan');

      // Verify LAN replacement socket created during resume() received browser WS ticket subprotocols!
      const lanWs = FakeWs.instances.slice(countBeforeResume).find((w) => w.url === 'ws://192.168.1.50:4420/ws');
      expect(lanWs).toBeDefined();
      expect(lanWs?.protocolsOrOpts).toEqual(['goodvibes-v4', 'gv-ticket.tok_resume_ticket_123']);
      expect(ticketRequests.some((u) => u === 'http://192.168.1.50:4420/api/ws-ticket')).toBe(true);

      // Verify adopted WS has an error listener updating lastError cleanly
      (lanWs as unknown as { emit(t: string, e: unknown): void }).emit('error', {});
      expect(client.getState().lastError).toBe('WebSocket connection error');

      client.disconnect();
    } finally {
      if (origWindow === undefined) delete (globalThis as { window?: unknown }).window;
      else (globalThis as { window?: unknown }).window = origWindow;
    }
  });

  test('connectOrderedRoutes() gives direct routes a head start before trying relay and aborts hanging direct route on relay win', async () => {
    FakeWs.instances = [];
    FakeWs.failUrls = new Set();
    FakeWs.autoOpenUrls = new Set(); // Direct route HANGS (neither opens nor fails)

    const raceTimer = new FakeResumeTimer();
    let relayDialCount = 0;

    const daemonPeer = await createTestDaemonRelayPeer({
      onRequest: async ({ id, path, sendEncrypted }) => {
        if (path.startsWith('/api/events')) {
          await sendEncrypted({
            kind: 'stream-open',
            id,
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          });
        }
      },
    });

    const client = new GoodVibesClient({
      routes: [
        { id: 'direct_hang', kind: 'loopback', url: 'ws://127.0.0.1:4499/ws', primary: true },
        {
          id: 'relay_backup',
          kind: 'relay',
          url: 'wss://relay.example.test/ws',
          relay: {
            rendezvousId: daemonPeer.rendezvousId,
            daemonStaticPub: daemonPeer.staticPubBase64Url,
          },
        },
      ],
      directHeadStartMs: 150,
      routeRaceTimer: raceTimer,
      relay: {
        socketFactory: async () => {
          relayDialCount += 1;
          const pair = createInMemoryRelaySocketPair();
          daemonPeer.attachServerSocket(pair.server);
          return pair.client;
        },
      },
      webSocketImpl: FakeWs as unknown as typeof WebSocket,
      reconnect: false,
    });

    const connectPromise = client.connect();
    // Before head-start timer fires, direct route was dialed and relay has NOT started yet
    expect(FakeWs.instances).toHaveLength(1);
    expect(FakeWs.instances[0]?.url).toBe('ws://127.0.0.1:4499/ws');
    expect(relayDialCount).toBe(0);
    expect(raceTimer.scheduled).toHaveLength(1);
    expect(raceTimer.scheduled[0]?.delayMs).toBe(150);

    // Head-start timer expires -> relay starts, wins, and hanging direct socket is closed!
    raceTimer.fireAll();
    await connectPromise;
    expect(relayDialCount).toBe(1);
    expect(client.getActiveRoute()?.id).toBe('relay_backup');
    expect(FakeWs.instances[0]?.readyState).toBe(FakeWs.CLOSED);

    client.disconnect();
  });

  test('ClientRelayTunnel interoperates end-to-end with @goodvibes/relay-protocol X25519 ChaCha20-Poly1305 responder', async () => {
    const pair = createInMemoryRelaySocketPair();
    const daemonKp = generateRawX25519KeyPair();
    const rid = deriveX25519RendezvousId(daemonKp.rawPublicKey);
    let daemonChannel: RelaySecureChannel | null = null;

    pair.server.onText((raw) => {
      const parsed = JSON.parse(raw) as { type: string; rid?: string; keyAgreement?: string; cipherSuite?: string };
      if (parsed.type === 'connect') {
        pair.server.sendText(JSON.stringify({
          type: 'connected',
          rid: parsed.rid ?? rid,
          pipeId: 'fedcba9876543210fedcba9876543210',
          ...(parsed.keyAgreement ? { keyAgreement: parsed.keyAgreement } : {}),
          ...(parsed.cipherSuite ? { cipherSuite: parsed.cipherSuite } : {}),
        }));
      }
    });

    pair.server.onBinary((bytes) => {
      void (async () => {
        if (!daemonChannel) {
          const res = await respondRawX25519RelayHandshake(
            {
              rendezvousId: rid,
              x25519RawPrivateKey: daemonKp.rawPrivateKey,
              x25519RawPublicKey: daemonKp.rawPublicKey,
            },
            bytes,
            'chacha20-poly1305',
          );
          daemonChannel = res.channel;
          pair.server.sendBinary(res.message2);
          return;
        }
        const pt = await daemonChannel.open(bytes);
        const req = JSON.parse(dec.decode(pt)) as { kind: string; id: string; path: string };
        if (req.kind === 'request') {
          const respBytes = encodeTunnelMessage({
            kind: 'response',
            id: req.id,
            status: 200,
            headers: { 'content-type': 'application/json' },
            bodyBase64: relayBase64UrlEncode(enc.encode(JSON.stringify({ suite: 'chacha20-poly1305', path: req.path }))),
          });
          pair.server.sendBinary(await daemonChannel.seal(respBytes));
        }
      })();
    });

    const tunnel = new ClientRelayTunnel(pair.client, {
      rendezvousId: rid,
      daemonStaticPub: daemonKp.rawPublicKey,
      keyAgreement: 'x25519',
      cipherSuite: 'chacha20-poly1305',
    });

    await tunnel.connect();
    expect(tunnel.secureChannel?.cipherSuite).toBe('chacha20-poly1305');
    expect(tunnel.verificationCode).toEqual(daemonChannel!.verificationCode);

    const resp = await tunnel.request({ method: 'GET', path: '/api/x25519-check' });
    expect(resp.status).toBe(200);
    expect(JSON.parse(dec.decode(resp.body))).toEqual({ suite: 'chacha20-poly1305', path: '/api/x25519-check' });

    tunnel.close();
  });

  test('MultiEnvironmentConnectionPool manages N hosts simultaneously, updates routes dynamically, and skips sleeping laptops', async () => {
    FakeWs.instances = [];
    FakeWs.failUrls = new Set();
    FakeWs.autoOpenUrls = new Set([
      'ws://127.0.0.1:4501/ws',
      'ws://100.64.0.2:4502/ws',
      'ws://192.168.1.88:4503/ws',
    ]);

    const pool = new MultiEnvironmentConnectionPool({
      defaultClientOptions: {
        webSocketImpl: FakeWs as unknown as typeof WebSocket,
        reconnect: false,
      },
    });

    await pool.updateClusterMembership(
      [
        {
          environmentId: 'workstation',
          label: 'Linux Workstation',
          powerState: 'online',
          routes: [{ id: 'ws_loop', kind: 'loopback', url: 'ws://127.0.0.1:4501/ws', primary: true }],
        },
        {
          environmentId: 'laptop',
          label: 'MacBook Air',
          powerState: 'sleeping',
          routes: [{ id: 'mac_lan', kind: 'lan', url: 'ws://192.168.1.88:4503/ws' }],
        },
        {
          environmentId: 'staging',
          label: 'Staging Box',
          powerState: 'online',
          routes: [{ id: 'stg_ts', kind: 'tailnet', url: 'ws://100.64.0.2:4502/ws' }],
        },
      ],
      { autoConnect: true },
    );

    expect(pool.getClient('workstation')?.getState().connection).toBe('connected');
    expect(pool.getClient('staging')?.getState().connection).toBe('connected');
    // Sleeping laptop was NEVER dialed!
    expect(pool.getClient('laptop')?.getState().connection).toBe('disconnected');
    expect(FakeWs.instances.some((w) => w.url === 'ws://192.168.1.88:4503/ws')).toBe(false);

    const envs = pool.listEnvironments();
    expect(envs.map((e) => e.environmentId)).toEqual(['workstation', 'laptop', 'staging']);
    expect(envs.find((e) => e.environmentId === 'laptop')?.powerState).toBe('sleeping');

    // resumeAll() skips sleeping laptop cleanly
    const resumeTimer = new FakeResumeTimer();
    const resumePromise = pool.resumeAll({ resumeReplacementAfterMs: 150, timer: resumeTimer });
    resumeTimer.fireAll();
    const resumeResults = await resumePromise;
    expect(resumeResults['laptop']?.skipped).toBe(true);
    expect(resumeResults['workstation']?.ok).toBe(true);
    expect(resumeResults['staging']?.ok).toBe(true);

    // Dynamic route update & laptop wakes up -> connects cleanly; workstation sleeps -> disconnects cleanly
    pool.setRoutes('laptop', [{ id: 'mac_lan_v2', kind: 'lan', url: 'ws://192.168.1.88:4503/ws', primary: true }]);
    await pool.updateClusterMembership(
      [
        {
          environmentId: 'workstation',
          powerState: 'sleeping',
          routes: [{ id: 'ws_loop', kind: 'loopback', url: 'ws://127.0.0.1:4501/ws', primary: true }],
        },
        {
          environmentId: 'laptop',
          powerState: 'online',
          routes: [{ id: 'mac_lan_v2', kind: 'lan', url: 'ws://192.168.1.88:4503/ws', primary: true }],
        },
      ],
      { pruneMissing: true, autoConnect: true },
    );

    expect(pool.getClient('staging')).toBeNull();
    expect(pool.getClient('workstation')?.getState().connection).toBe('disconnected');
    expect(pool.getClient('laptop')?.getState().connection).toBe('connected');

    pool.dispose();
    expect(pool.isDisposed).toBe(true);
    expect(pool.listEnvironments()).toHaveLength(0);
  });

  test('GoodVibesClient compact option appends ?compact=1 on WS, direct SSE, and relay SSE and decodes $ids payloads', async () => {
    FakeWs.instances = [];
    FakeWs.failUrls = new Set();
    FakeWs.autoOpenUrls = new Set();

    // 1. Direct WS appends ?compact=1 and transparently expands $ids frames
    const wsClient = new GoodVibesClient({
      wsUrl: 'ws://127.0.0.1:4601/ws',
      compact: true,
      reconnect: false,
      webSocketImpl: FakeWs as unknown as typeof WebSocket,
    });
    const connectWsP = wsClient.connect();
    const ws = FakeWs.instances[0]!;
    expect(ws.url).toBe('ws://127.0.0.1:4601/ws?compact=1');
    ws.triggerOpen();
    await connectWsP;

    const compactedEventFrame = compactWireIds({
      kind: 'event',
      envelope: {
        seq: 1,
        eventId: 'evt_compact_1',
        ts: 1_700_000_000_000,
        event: {
          type: 'session.created',
          session: {
            id: 'sess_repeated_id',
            projectId: 'proj_repeated_id',
            title: 'Compact WS',
            status: 'idle',
            driverId: 'native',
            model: 'gpt-5',
            createdAt: 1,
            updatedAt: 1,
          },
          parentSessionId: 'sess_repeated_id',
        },
      },
    });
    expect('$ids' in compactedEventFrame).toBe(true);
    ws.emitMessage(JSON.stringify(compactedEventFrame));
    expect(wsClient.getState().sessions.find((s) => s.id === 'sess_repeated_id')?.title).toBe('Compact WS');
    wsClient.disconnect();

    // 2. Direct SSE appends ?compact=1 and transparently expands $ids events
    const seenSseUrls: string[] = [];
    const compactedSseEnvelope = compactWireIds({
      seq: 2,
      eventId: 'evt_sse_compact',
      ts: 1_700_000_000_001,
      event: {
        type: 'session.created',
        session: {
          id: 'sess_sse_compact_id',
          projectId: 'proj_sse_compact',
          title: 'Compact SSE',
          status: 'idle',
          driverId: 'native',
          model: 'gpt-5',
          createdAt: 2,
          updatedAt: 2,
        },
        parentSessionId: 'sess_sse_compact_id',
      },
    });
    expect('$ids' in compactedSseEnvelope).toBe(true);
    const ssePayload = `event: event\ndata: ${JSON.stringify(compactedSseEnvelope)}\n\n`;
    const sseClient = new GoodVibesClient({
      httpBaseUrl: 'http://127.0.0.1:4602',
      transport: 'sse',
      compact: true,
      showsFiles: true,
      reconnect: false,
      fetchImpl: (async (input: string | URL | Request) => {
        seenSseUrls.push(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
        return new Response(
          new ReadableStream<Uint8Array>({
            start(ctrl) {
              ctrl.enqueue(enc.encode(ssePayload));
              ctrl.close();
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        );
      }) as typeof fetch,
    });
    await sseClient.connect();
    await Promise.resolve();
    await Promise.resolve();
    expect(seenSseUrls[0]).toBe('http://127.0.0.1:4602/api/events?compact=1&files=later');
    expect(sseClient.getState().sessions.find((s) => s.id === 'sess_sse_compact_id')?.title).toBe('Compact SSE');
    sseClient.disconnect();
  });

  test('GoodVibesClient.resume() falls back to cooled-down routes and cleans up winning relay tunnel when SSE fails', async () => {
    FakeWs.instances = [];
    FakeWs.failUrls = new Set();
    FakeWs.autoOpenUrls = new Set();

    // 1. All routes in cooldown -> resume() falls back to includeInCooldown: true and recovers
    const selector = new MultiRouteSelector([], { nowFn: () => 10_000 });
    const route = { id: 'loop_1', kind: 'loopback' as const, url: 'ws://127.0.0.1:4603/ws', primary: true };
    selector.setRoutes([route]);
    selector.markFailed(getRouteKey(route), { reason: 'sleep-drop' });
    expect(selector.listOrderedCandidates({ includeInCooldown: false })).toHaveLength(0);

    FakeWs.autoOpenUrls = new Set(['ws://127.0.0.1:4603/ws']);
    const client = new GoodVibesClient({
      routeSelector: selector,
      reconnect: false,
      webSocketImpl: FakeWs as unknown as typeof WebSocket,
    });
    const resumeTimer = new FakeResumeTimer();
    const resumedP = client.resume({ resumeReplacementAfterMs: 10, timer: resumeTimer });
    await Promise.resolve();
    resumeTimer.fireAll();
    const wonRoute = await resumedP;
    expect(wonRoute?.id).toBe('loop_1');
    expect(client.getState().connection).toBe('connected');
    client.disconnect();

    // 2. Relay wins resume() race, but connectSse() returns HTTP 500 -> tunnel is closed & route marked failed
    let closedReason: string | undefined;
    const failingTunnel: RelayTunnelConnection = {
      isConnected: true,
      activePipeId: 'pipe_resume_fail',
      transcriptHash: new Uint8Array(32),
      verificationCode: { numericCode: '123456', hexFingerprint: '0000-0000-0000-0000', words: ['a', 'b', 'c', 'd'] },
      ping: async () => 1,
      request: async () => ({ status: 500, headers: {}, body: new Uint8Array() }),
      cancelRequest: async () => {},
      fetch: async () => new Response('boom', { status: 500 }),
      close: (reason?: string) => { closedReason = reason; },
      onClose: () => () => {},
    };
    const relaySelector = new MultiRouteSelector([], { nowFn: () => 20_000 });
    const relayRoute = {
      id: 'rel_1',
      kind: 'relay' as const,
      url: 'wss://relay.example.test/ws',
      relay: { rendezvousId: 'rid_resume_fail', daemonStaticPub: new Uint8Array(65).fill(4) },
    };
    relaySelector.setRoutes([relayRoute]);
    const relayClient = new GoodVibesClient({
      routeSelector: relaySelector,
      reconnect: false,
      relay: {
        dialer: {
          dial: async () => failingTunnel,
        },
      },
    });
    const relayTimer = new FakeResumeTimer();
    const relayResumeP = relayClient.resume({ resumeReplacementAfterMs: 10, timer: relayTimer });
    await Promise.resolve();
    relayTimer.fireAll();
    await expect(relayResumeP).rejects.toThrow(/SSE connection failed \(500\)/);
    expect(closedReason).toBe('sse-open-failed');
    expect(relaySelector.getRouteHealth(getRouteKey(relayRoute))?.consecutiveFailures).toBe(1);
    relayClient.disconnect();
  });

  test('disconnect() during connectOrderedRoutes() aborts in-flight dials, cancels head-start timer, and blocks stale relay launch', async () => {
    FakeWs.instances = [];
    FakeWs.failUrls = new Set();
    FakeWs.autoOpenUrls = new Set();

    let relayDialCalls = 0;
    const raceTimer = new FakeResumeTimer();
    const client = new GoodVibesClient({
      routes: [
        { id: 'lan_slow', kind: 'lan', url: 'ws://192.168.1.99:4604/ws', primary: true },
        {
          id: 'rel_backup',
          kind: 'relay',
          url: 'wss://relay.example.test/ws',
          relay: { rendezvousId: 'rid_cancel_race', daemonStaticPub: new Uint8Array(65).fill(4) },
        },
      ],
      directHeadStartMs: 250,
      routeRaceTimer: raceTimer,
      reconnect: false,
      webSocketImpl: FakeWs as unknown as typeof WebSocket,
      relay: {
        dialer: {
          dial: async () => {
            relayDialCalls += 1;
            throw new Error('should never dial relay after disconnect');
          },
        },
      },
    });

    const connectP = client.connect();
    await Promise.resolve();
    expect(FakeWs.instances).toHaveLength(1);
    const slowWs = FakeWs.instances[0]!;
    expect(slowWs.readyState).toBe(FakeWs.CONNECTING);

    // Disconnect while direct WS is still connecting and head-start timer is pending
    client.disconnect();
    await expect(connectP).rejects.toThrow(/Superseded by disconnect/i);
    expect(slowWs.readyState).toBe(FakeWs.CLOSED);

    // Even if a stale timer fires afterward, relay batch MUST NOT launch
    raceTimer.fireAll();
    await Promise.resolve();
    expect(relayDialCalls).toBe(0);
  });
});
