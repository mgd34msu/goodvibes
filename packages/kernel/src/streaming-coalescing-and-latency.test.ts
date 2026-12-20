import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import {
  defineModule,
  type EventEnvelope,
  type WsServerFrame,
} from '@goodvibes/contracts';
import {
  EventSink,
  KernelWsHub,
  ModuleRegistry,
  RpcLatencyTracker,
  SessionEngine,
} from './index.ts';

function reconstructFromEnvelopes(
  envelopes: readonly EventEnvelope[],
  kind: 'turn.delta' | 'turn.thinking_delta',
): string {
  let out = '';
  for (const env of envelopes) {
    const ev = env.event;
    if (ev.type !== kind) continue;
    const offset = ev.offset;
    if (offset === undefined || offset === out.length) {
      out += ev.delta;
    } else if (offset < out.length) {
      if (offset + ev.delta.length > out.length) {
        out += ev.delta.slice(out.length - offset);
      }
    } else if (env.seq > 0) {
      out += ev.delta;
    }
  }
  return out;
}

describe('WL-P1-G5-01 / BR1: Streaming delta coalescing & WS wire dedup', () => {
  test('500-token WS fanout sends zero duplicate full delta bodies to caught-up live clients and reconstructs exact transcripts for live, mid-stream, and reconnecting clients', async () => {
    const sink = new EventSink(':memory:');
    const registry = new ModuleRegistry(sink);
    const hub = new KernelWsHub(sink, registry);
    const engine = new SessionEngine(sink);

    try {
      const proj = engine.upsertProject({ name: 'stream-dedup', path: '/tmp/stream-dedup' });
      const sess = engine.createSession({ projectId: proj.id, title: '500-token test' });

      const seqBeforeTurn = sink.getCurrentSeq();

      // Client 1: live WS client connected BEFORE turn starts
      const liveFrames: WsServerFrame[] = [];
      const liveConn = hub.attach({
        send: (frame) => { liveFrames.push(frame); },
      });
      await liveConn.onMessage(JSON.stringify({ kind: 'subscribe', sinceSeq: 0, sessionId: sess.id }));
      liveFrames.length = 0;

      const turnId = 'turn_500';
      const assistantMessageId = 'asst_500';
      sink.commit([
        {
          sessionId: sess.id,
          event: {
            type: 'turn.started',
            sessionId: sess.id,
            turnId,
            userMessageId: 'user_500',
            assistantMessageId,
            driverId: 'native',
          },
        },
      ]);

      // Stream 500 text tokens + 50 thinking tokens
      let expectedText = '';
      let expectedThinking = '';
      let midFrames: WsServerFrame[] = [];
      let midConn: ReturnType<typeof hub.attach> | null = null;
      let midAttached = false;

      for (let i = 0; i < 500; i += 1) {
        const tok = `tok_${i} `;
        expectedText += tok;
        engine.emitDelta(sess.id, turnId, assistantMessageId, tok);

        // Verify zero-TTFT: first token flushed immediately to live WS client at offset 0!
        if (i === 0) {
          const firstLive = liveFrames.find(
            (f): f is Extract<WsServerFrame, { kind: 'event' }> =>
              f.kind === 'event' && f.envelope.seq === 0 && f.envelope.event.type === 'turn.delta',
          );
          expect(firstLive).toBeDefined();
          expect(firstLive?.envelope.event.type === 'turn.delta' ? firstLive.envelope.event.offset : -1).toBe(0);
          expect(firstLive?.envelope.event.type === 'turn.delta' ? firstLive.envelope.event.delta : '').toBe('tok_0 ');
        }

        // Attach a mid-stream WS client after 40 tokens (mid-batch, after live 256-char chunk already fired,
        // before durable 512-char commit fires!) so it missed early live deltas.
        if (!midAttached && expectedText.length >= 280 && expectedText.length < 480) {
          midAttached = true;
          midFrames = [];
          midConn = hub.attach({
            send: (frame) => { midFrames.push(frame); },
          });
          await midConn.onMessage(JSON.stringify({
            kind: 'subscribe',
            sinceSeq: seqBeforeTurn,
            sessionId: sess.id,
          }));
        }
      }

      for (let i = 0; i < 50; i += 1) {
        const think = `think_${i} `;
        expectedThinking += think;
        engine.emitThinkingDelta(sess.id, turnId, assistantMessageId, think);
      }

      sink.flushStreamingDeltas();
      engine.settleTurnCompleted(sess.id, turnId, assistantMessageId, expectedText);

      // 1. Live client assertions: ZERO durable full-body turn.delta / turn.thinking_delta frames!
      const liveEnvelopes = liveFrames
        .filter((f): f is Extract<WsServerFrame, { kind: 'event' }> => f.kind === 'event')
        .map((f) => f.envelope);

      const liveDurableFullBodies = liveEnvelopes.filter(
        (e) => e.seq > 0 && (e.event.type === 'turn.delta' || e.event.type === 'turn.thinking_delta'),
      );
      const liveDurableAcks = liveEnvelopes.filter(
        (e) => e.seq > 0 && e.event.type === 'turn.delta_ack',
      );
      const liveEphemeralDeltas = liveEnvelopes.filter(
        (e) => e.seq === 0 && (e.event.type === 'turn.delta' || e.event.type === 'turn.thinking_delta'),
      );

      expect(liveDurableFullBodies.length).toBe(0);
      expect(liveDurableAcks.length).toBeGreaterThan(0);
      // Coalescing reduced 550 raw token emits into far fewer live frames
      expect(liveEphemeralDeltas.length).toBeLessThan(60);

      // Live client reconstructs exact text & thinking transcripts with zero missing or duplicate characters
      expect(reconstructFromEnvelopes(liveEnvelopes, 'turn.delta')).toBe(expectedText);
      expect(reconstructFromEnvelopes(liveEnvelopes, 'turn.thinking_delta')).toBe(expectedThinking);

      // Sum of ack lengths matches total persisted text & thinking lengths
      const ackedTextLen = liveDurableAcks
        .filter((e) => e.event.type === 'turn.delta_ack' && e.event.deltaKind === 'text')
        .reduce((sum, e) => sum + (e.event.type === 'turn.delta_ack' ? e.event.length : 0), 0);
      const ackedThinkingLen = liveDurableAcks
        .filter((e) => e.event.type === 'turn.delta_ack' && e.event.deltaKind === 'thinking')
        .reduce((sum, e) => sum + (e.event.type === 'turn.delta_ack' ? e.event.length : 0), 0);
      expect(ackedTextLen).toBe(expectedText.length);
      expect(ackedThinkingLen).toBe(expectedThinking.length);

      // 2. Mid-stream client assertions: received FULL durable delta for the batch it partially missed,
      //    AND compact turn.delta_ack for subsequent batches it received live, reconstructing exact text!
      expect(midAttached).toBe(true);
      const midEnvelopes = midFrames
        .filter((f): f is Extract<WsServerFrame, { kind: 'event' }> => f.kind === 'event')
        .map((f) => f.envelope);
      const midDurableFullBodies = midEnvelopes.filter(
        (e) => e.seq > 0 && e.event.type === 'turn.delta',
      );
      const midDurableAcks = midEnvelopes.filter(
        (e) => e.seq > 0 && e.event.type === 'turn.delta_ack',
      );
      expect(midDurableFullBodies.length).toBeGreaterThanOrEqual(1);
      expect(midDurableAcks.length).toBeGreaterThan(0);
      expect(reconstructFromEnvelopes(midEnvelopes, 'turn.delta')).toBe(expectedText);
      expect(reconstructFromEnvelopes(midEnvelopes, 'turn.thinking_delta')).toBe(expectedThinking);

      // 3. Reconnecting client calling subscribe({ sinceSeq }) + readEventsSince() gets FULL durable deltas from SQLite!
      const replay = sink.readEventsSince(seqBeforeTurn, sess.id);
      expect(replay.gap).toBe(false);
      expect(replay.events.some((e) => e.event.type === 'turn.delta_ack')).toBe(false);
      expect(reconstructFromEnvelopes(replay.events, 'turn.delta')).toBe(expectedText);
      expect(reconstructFromEnvelopes(replay.events, 'turn.thinking_delta')).toBe(expectedThinking);

      const reconnectFrames: WsServerFrame[] = [];
      const reconnectConn = hub.attach({
        send: (frame) => { reconnectFrames.push(frame); },
      });
      await reconnectConn.onMessage(JSON.stringify({
        kind: 'subscribe',
        sinceSeq: seqBeforeTurn,
        sessionId: sess.id,
      }));
      const reconnectEnvelopes = reconnectFrames
        .filter((f): f is Extract<WsServerFrame, { kind: 'event' }> => f.kind === 'event')
        .map((f) => f.envelope);
      expect(reconnectEnvelopes.some((e) => e.event.type === 'turn.delta_ack')).toBe(false);
      expect(reconstructFromEnvelopes(reconnectEnvelopes, 'turn.delta')).toBe(expectedText);
      expect(reconstructFromEnvelopes(reconnectEnvelopes, 'turn.thinking_delta')).toBe(expectedThinking);

      liveConn.onClose();
      midConn?.onClose();
      reconnectConn.onClose();
    } finally {
      hub.dispose();
      engine.dispose();
      sink.close();
    }
  });
});

describe('WL-P1-G5-04: Kernel RpcLatencyTracker & ModuleRegistry metrics', () => {
  test('computes accurate p50/p95/p99/max percentiles, enforces 256-sample ring bound, and counts errors', () => {
    const tracker = new RpcLatencyTracker();

    // Empty state
    const empty = tracker.getSnapshot();
    expect(empty.global).toEqual({ count: 0, errors: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0 });
    expect(empty.byMethod).toEqual({});

    // Exact percentile check on 1..100
    for (let i = 1; i <= 100; i += 1) {
      tracker.record('session.list', i, i % 10 === 0);
    }
    const snap100 = tracker.getSnapshot();
    expect(snap100.byMethod['session.list']).toEqual({
      count: 100,
      errors: 10,
      p50Ms: 50,
      p95Ms: 95,
      p99Ms: 99,
      maxMs: 100,
    });
    expect(snap100.global).toEqual(snap100.byMethod['session.list']!);

    // 256-sample ring bound: fill 256 slow samples (500ms), then overwrite with 256 fast samples (4ms)
    const ringTracker = new RpcLatencyTracker();
    for (let i = 0; i < 256; i += 1) {
      ringTracker.record('ring.op', 500, false);
    }
    expect(ringTracker.getSnapshot().byMethod['ring.op']?.maxMs).toBe(500);

    for (let i = 0; i < 256; i += 1) {
      ringTracker.record('ring.op', 4, i < 3);
    }
    const afterOverwrite = ringTracker.getSnapshot().byMethod['ring.op'];
    expect(afterOverwrite).toEqual({
      count: 512,
      errors: 3,
      p50Ms: 4,
      p95Ms: 4,
      p99Ms: 4,
      maxMs: 4,
    });

    // Exact 1..256 percentile check
    const full256 = new RpcLatencyTracker();
    for (let i = 1; i <= 256; i += 1) {
      full256.record('exact.256', i, false);
    }
    expect(full256.getSnapshot().byMethod['exact.256']).toEqual({
      count: 256,
      errors: 0,
      p50Ms: 128,
      p95Ms: 244,
      p99Ms: 254,
      maxMs: 256,
    });
  });

  test('ModuleRegistry.invoke records latency and error counts across success, throw, validation, auth, and missing methods', async () => {
    const sink = new EventSink(':memory:');
    const registry = new ModuleRegistry(sink);
    try {
      await registry.register(defineModule({
        manifest: {
          id: 'mod-latency-test',
          name: 'Latency Test',
          version: '1.0.0',
          kind: 'plugin',
          description: 'Latency tracking test module',
          capabilities: ['rpc'],
        },
        setup(ctx) {
          ctx.registerRpc({
            method: 'lat.ok',
            riskClass: 'read',
            description: 'Succeeds',
            inputSchema: z.object({ value: z.number() }),
            handler: ({ value }) => ({ doubled: value * 2 }),
          });
          ctx.registerRpc({
            method: 'lat.throw',
            riskClass: 'write',
            description: 'Throws',
            inputSchema: z.object({}),
            handler: async () => {
              throw new Error('intentional handler boom');
            },
          });
        },
      }));

      const r1 = await registry.invoke('lat.ok', { value: 21 });
      expect(r1.ok).toBe(true);
      const r2 = await registry.invoke('lat.ok', { value: 'bad-type' });
      expect(r2.ok).toBe(false);
      const r3 = await registry.invoke('lat.throw', {});
      expect(r3.ok).toBe(false);
      const r4 = await registry.invoke('lat.ok', { value: 1 }, undefined, () => 'denied');
      expect(r4.ok).toBe(false);
      const r5 = await registry.invoke('lat.missing', {});
      expect(r5.ok).toBe(false);

      const metrics = registry.getRpcLatencyMetrics();
      expect(metrics.global.count).toBe(5);
      expect(metrics.global.errors).toBe(4);
      expect(metrics.global.p50Ms).toBeGreaterThanOrEqual(0);
      expect(metrics.global.maxMs).toBeGreaterThanOrEqual(metrics.global.p99Ms);
      expect(metrics.global.p99Ms).toBeGreaterThanOrEqual(metrics.global.p95Ms);
      expect(metrics.global.p95Ms).toBeGreaterThanOrEqual(metrics.global.p50Ms);

      expect(metrics.byMethod['lat.ok']?.count).toBe(3);
      expect(metrics.byMethod['lat.ok']?.errors).toBe(2);
      expect(metrics.byMethod['lat.throw']?.count).toBe(1);
      expect(metrics.byMethod['lat.throw']?.errors).toBe(1);
      expect(metrics.byMethod['lat.missing']?.count).toBe(1);
      expect(metrics.byMethod['lat.missing']?.errors).toBe(1);
    } finally {
      await registry.disposeAll();
      sink.close();
    }
  });
});
