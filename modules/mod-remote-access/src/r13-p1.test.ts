import { describe, expect, test } from 'bun:test';
import {
  RELAY_PROTOCOL_VERSION,
  RelayDaemonRegistration,
  RelayTunnelClient,
  connectRelayWebSocket,
  createBunRelayServer,
  generateRelayIdentity,
  parseRelayControlFrame,
  type DaemonLocalResponse,
  type RelayControlFrame,
  type RelaySocket,
} from './index.ts';

async function okDispatch(): Promise<DaemonLocalResponse> {
  return { status: 200, headers: { 'content-type': 'text/plain' }, body: new TextEncoder().encode('ok') };
}

describe('Milestone J R13 P1-1: live WebSocket RelaySocket adapter fidelity', () => {
  test('[P1-1] connectRelayWebSocket throws on closed send, buffers early text/binary frames, and replays early close', async () => {
    const srv = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req, server) {
        if (server.upgrade(req)) return undefined;
        return new Response('Upgrade required', { status: 426 });
      },
      websocket: {
        open(ws) {
          ws.send('early-text-1');
          ws.send(new Uint8Array([11, 22, 33]));
          ws.send('early-text-2');
          ws.close(1008, 'early-close-reason');
        },
        message() {},
      },
    });

    try {
      const sock = await connectRelayWebSocket(`ws://127.0.0.1:${srv.port}/ws`, { allowLoopback: true });

      // Wait ONLY on close without registering onText/onBinary yet.
      // TCP stream ordering guarantees all three early frames have already fired `message`
      // on the client WebSocket before `close` fires.
      const firstClose = await new Promise<{ readonly code?: number | undefined; readonly reason?: string | undefined }>((resolve) => {
        sock.onClose((code, reason) => resolve({ code, reason }));
      });
      expect(firstClose.code).toBe(1008);
      expect(firstClose.reason).toBe('early-close-reason');

      // 1. Sending on a closed client WebSocket must throw (never silently drop).
      expect(() => sock.sendText('after-close')).toThrow(/not open/i);
      expect(() => sock.sendBinary(new Uint8Array([1, 2, 3]))).toThrow(/not open/i);

      // 2. Late onText / onBinary registration flushes buffered early frames in FIFO order.
      const receivedTexts: string[] = [];
      sock.onText((msg) => receivedTexts.push(msg));
      expect(receivedTexts).toEqual(['early-text-1', 'early-text-2']);

      const receivedBins: Uint8Array[] = [];
      sock.onBinary((bytes) => receivedBins.push(bytes));
      expect(receivedBins.length).toBe(1);
      expect(Array.from(receivedBins[0] ?? [])).toEqual([11, 22, 33]);

      // 3. Late onClose registration immediately replays recorded close state.
      const replayedCloses: Array<{ readonly code?: number | undefined; readonly reason?: string | undefined }> = [];
      sock.onClose((code, reason) => {
        replayedCloses.push({ code, reason });
      });
      expect(replayedCloses).toEqual([{ code: 1008, reason: 'early-close-reason' }]);

      // 4. RelayDaemonRegistration.connectSocket on an already-closed socket transitions cleanly
      //    to 'reconnecting' via replayed onClose without throwing or hanging in 'connecting'.
      const { identity } = await generateRelayIdentity();
      const observedStates: string[] = [];
      const reg = new RelayDaemonRegistration({
        identity,
        dispatchLocalRequest: okDispatch,
        onStateChange: (s) => observedStates.push(s),
      });
      reg.connectSocket(sock);
      expect(reg.getStatus().state).toBe('reconnecting');
      expect(reg.getStatus().lastError).toBe('early-close-reason');
      expect(observedStates).toEqual(['connecting', 'reconnecting']);
      reg.stop();

      // 5. RelayTunnelClient constructed on an already-closed socket tears down immediately
      //    and rejects connect() without hanging.
      const tunnel = new RelayTunnelClient(sock, {
        rendezvousId: identity.rendezvousId,
        daemonStaticPub: identity.rawPublicKey,
      });
      expect(tunnel.isConnected).toBe(false);
      await expect(tunnel.connect()).rejects.toThrow(/closed/i);
    } finally {
      srv.stop(true);
    }
  });

  test('[P1-1] connectRelayWebSocket delivers buffered early frames on open socket, continues live delivery, isolates throwing close handlers, and throws immediately on local close()', async () => {
    const srv = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req, server) {
        if (server.upgrade(req)) return undefined;
        return new Response('Upgrade required', { status: 426 });
      },
      websocket: {
        open(ws) {
          ws.send('early-open-1');
          ws.send('early-open-2');
          ws.send(new Uint8Array([42, 43]));
        },
        message(ws, message) {
          if (message === 'send-live') {
            ws.send('live-text-3');
            ws.send(new Uint8Array([99]));
          }
        },
      },
    });

    try {
      const sock = await connectRelayWebSocket(`ws://127.0.0.1:${srv.port}/ws`, { allowLoopback: true });

      // Attach ONLY onBinary first; receiving the binary frame proves the two earlier text frames
      // have already arrived and been buffered while textHandlers was empty.
      const binFrames: Uint8Array[] = [];
      await new Promise<void>((resolve) => {
        sock.onBinary((bytes) => {
          binFrames.push(bytes);
          if (binFrames.length === 1) resolve();
        });
      });
      expect(Array.from(binFrames[0] ?? [])).toEqual([42, 43]);

      // Attach onText now: both early text frames must flush synchronously in FIFO order.
      const textFrames: string[] = [];
      let resolveLiveText: (() => void) | null = null;
      const liveTextDone = new Promise<void>((resolve) => {
        resolveLiveText = resolve;
      });
      sock.onText((msg) => {
        textFrames.push(msg);
        if (msg === 'live-text-3') resolveLiveText?.();
      });
      expect(textFrames).toEqual(['early-open-1', 'early-open-2']);

      // Verify live text & binary messages continue arriving normally after early flush.
      const liveBinDone = new Promise<void>((resolve) => {
        sock.onBinary((bytes) => {
          if (bytes.length === 1 && bytes[0] === 99) resolve();
        });
      });
      sock.sendText('send-live');
      await Promise.all([liveTextDone, liveBinDone]);
      expect(textFrames).toEqual(['early-open-1', 'early-open-2', 'live-text-3']);

      // Verify throwing close handler does not block sibling close handlers,
      // and local close() immediately causes sendText/sendBinary to throw (CLOSING/CLOSED).
      let secondCloseCalled = false;
      const closeDone = new Promise<void>((resolve) => {
        sock.onClose(() => {
          throw new Error('boom-in-close-handler');
        });
        sock.onClose(() => {
          secondCloseCalled = true;
          resolve();
        });
      });
      sock.close(1000, 'local-shutdown');
      expect(() => sock.sendText('during-closing')).toThrow(/not open/i);
      expect(() => sock.sendBinary(new Uint8Array([7]))).toThrow(/not open/i);
      await closeDone;
      expect(secondCloseCalled).toBe(true);
    } finally {
      srv.stop(true);
    }
  });

  test('[P1-1] createBunRelayServer throws on closed ServerWebSocket and triggers RelayServer pipe rollback instead of ghost connected', async () => {
    const bunRelay = createBunRelayServer({
      maxDaemons: 8,
      maxPipes: 8,
      maxPipesPerDaemon: 4,
    });
    const { identity } = await generateRelayIdentity();
    const attachedAdapters: RelaySocket[] = [];
    const deferredDaemonClosers: Array<() => void> = [];
    let attachCount = 0;

    // Intercept attach() purely to capture the real createBunRelayServer adapter and hold the daemon's
    // onClose detach callback for one beat so we can deterministically exercise the real ServerWebSocket
    // closed-send window on connect -> pipe-open.
    const origAttach = bunRelay.relayServer.attach.bind(bunRelay.relayServer);
    bunRelay.relayServer.attach = (realAdapter: RelaySocket): void => {
      attachCount += 1;
      attachedAdapters.push(realAdapter);
      if (attachCount === 2) {
        // Second connection is the daemon; wrap ONLY onClose to defer RelayServer's detach.
        const wrappedDaemonAdapter: RelaySocket = {
          remoteAddress: realAdapter.remoteAddress,
          sendText: (data) => realAdapter.sendText(data),
          sendBinary: (data) => realAdapter.sendBinary(data),
          close: (code, reason) => realAdapter.close(code, reason),
          onText: (cb) => realAdapter.onText(cb),
          onBinary: (cb) => realAdapter.onBinary(cb),
          onClose: (cb) => {
            realAdapter.onClose((code, reason) => {
              deferredDaemonClosers.push(() => cb(code, reason));
            });
          },
        };
        origAttach(wrappedDaemonAdapter);
        return;
      }
      origAttach(realAdapter);
    };

    try {
      // Part A: Direct proof on a real createBunRelayServer ServerWebSocket adapter.
      const probeClient = await connectRelayWebSocket(bunRelay.url, { allowLoopback: true });
      const probeClientClosed = new Promise<void>((resolve) => {
        probeClient.onClose(() => resolve());
      });
      const probeServerAdapter = attachedAdapters[0];
      expect(probeServerAdapter).toBeDefined();
      probeServerAdapter!.close(1000, 'probe-close');
      await probeClientClosed;

      expect(() => probeServerAdapter!.sendText('ghost-text')).toThrow(/ServerWebSocket/i);
      expect(() => probeServerAdapter!.sendBinary(new Uint8Array([1, 2, 3]))).toThrow(/ServerWebSocket/i);

      const lateServerCloses: Array<{ readonly code?: number | undefined; readonly reason?: string | undefined }> = [];
      probeServerAdapter!.onClose((code, reason) => {
        lateServerCloses.push({ code, reason });
      });
      expect(lateServerCloses.length).toBe(1);
      expect(lateServerCloses[0]?.code).toBe(1000);

      // Part B: Real RelayServer pipe rollback when daemon's real ServerWebSocket is closed
      // before RelayServer's detach runs.
      const daemonWs = await connectRelayWebSocket(bunRelay.url, { allowLoopback: true });
      const reg = new RelayDaemonRegistration({
        identity,
        dispatchLocalRequest: okDispatch,
      });
      reg.connectSocket(daemonWs);
      expect(await reg.waitUntilState('registered')).toBe('registered');
      expect(bunRelay.relayServer.stats().registeredDaemons).toBe(1);
      const daemonServerAdapter = attachedAdapters[1];
      expect(daemonServerAdapter).toBeDefined();

      // Close the real server-side daemon WebSocket while deferring RelayServer's onClose cleanup.
      const daemonClientClosed = new Promise<void>((resolve) => {
        daemonWs.onClose(() => resolve());
      });
      daemonServerAdapter!.close(1001, 'abrupt-daemon-drop');
      await daemonClientClosed;

      // RelayServer still thinks the daemon is registered, while the underlying ServerWebSocket is closed.
      expect(bunRelay.relayServer.stats().registeredDaemons).toBe(1);

      // Connect a real client and send `connect` targeting the daemon.
      const clientWs = await connectRelayWebSocket(bunRelay.url, { allowLoopback: true });
      const frames: RelayControlFrame[] = [];
      const firstFrame = await new Promise<RelayControlFrame>((resolve) => {
        clientWs.onText((raw) => {
          const parsed = parseRelayControlFrame(raw);
          if (parsed) {
            frames.push(parsed);
            if (frames.length === 1) resolve(parsed);
          }
        });
        clientWs.sendText(JSON.stringify({
          type: 'connect',
          version: RELAY_PROTOCOL_VERSION,
          rid: identity.rendezvousId,
        } satisfies RelayControlFrame));
      });

      // Because createBunRelayServer's sendText threw on the closed ServerWebSocket, RelayServer
      // rolled back the pipe and returned daemon-offline instead of a ghost `connected` frame.
      expect(firstFrame.type).toBe('error');
      if (firstFrame.type === 'error') {
        expect(firstFrame.code).toBe('daemon-offline');
      }
      expect(frames.some((f) => f.type === 'connected')).toBe(false);
      expect(bunRelay.relayServer.stats().activePipes).toBe(0);

      // Flush deferred detach and clean up.
      for (const closer of deferredDaemonClosers) closer();
      expect(bunRelay.relayServer.stats().registeredDaemons).toBe(0);
      clientWs.close(1000, 'test-done');
      reg.stop();
    } finally {
      bunRelay.stop();
    }
  });

  test('[P1-1] createBunRelayServer immediate capacity rejection is never lost across connectRelayWebSocket -> RelayTunnelClient', async () => {
    const bunRelay = createBunRelayServer({
      maxAttachedSockets: 1,
    });
    const { identity } = await generateRelayIdentity();
    let holder: RelaySocket | null = null;

    try {
      // Fill the single attached socket slot.
      holder = await connectRelayWebSocket(bunRelay.url, { allowLoopback: true });

      // Second connection is accepted at HTTP upgrade, then immediately sent an error frame
      // and closed synchronously inside createBunRelayServer's websocket.open().
      const rejectedSock = await connectRelayWebSocket(bunRelay.url, { allowLoopback: true });
      const tunnel = new RelayTunnelClient(rejectedSock, {
        rendezvousId: identity.rendezvousId,
        daemonStaticPub: identity.rawPublicKey,
        handshakeTimeoutMs: 5_000,
      });

      // Must reject promptly from the early error/close rather than hanging until handshakeTimeoutMs.
      await expect(tunnel.connect()).rejects.toThrow(/(capacity|closed|not open)/i);
    } finally {
      holder?.close(1000, 'done');
      bunRelay.stop();
    }
  });
});
