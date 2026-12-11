import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { defineModule, WEBSOCKET_CHUNK_CHARS, type EventEnvelope, type WsServerFrame } from '@goodvibes/contracts';
import {
  acquireHomeSingleWriterLock,
  encodeWebSocketMessage,
  EventSink,
  HomeLockBusyError,
  HomeLockUnavailableError,
  KernelWsHub,
  ModuleRegistry,
  SessionEngine,
  sweepStaleWebSocketOutboxes,
  WebSocketMessageAssembler,
  WebSocketOutbox,
} from './index.ts';

function createTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe('Milestone A: Spine durability, outbox worker, home lock & WS transport', () => {
  test('PRAGMA busy_timeout is 5000 and streaming deltas broadcast per-token live while batching SQLite commits', () => {
    const sink = new EventSink(':memory:');
    try {
      const busy = sink.db.query<{ timeout: number }, []>('PRAGMA busy_timeout').get();
      expect(busy?.timeout).toBe(5000);

      const engine = new SessionEngine(sink);
      const proj = engine.upsertProject({ name: 'alpha', path: '/tmp/alpha' });
      const sess = engine.createSession({ projectId: proj.id, title: 'Delta batch test' });

      const liveTokens: EventEnvelope[] = [];
      const durableEvents: EventEnvelope[] = [];
      const unsubLive = sink.subscribeLiveDelta((e) => liveTokens.push(e));
      const unsubDurable = sink.subscribe((e) => durableEvents.push(e));

      const turnId = 'turn_batch_1';
      const assistantMessageId = 'msg_asst_1';
      sink.commit([
        {
          event: {
            type: 'turn.started',
            sessionId: sess.id,
            turnId,
            userMessageId: 'msg_u_1',
            assistantMessageId,
            driverId: 'native',
          },
          sessionId: sess.id,
        },
      ]);

      const beforeSeq = sink.getCurrentSeq();
      // Emit 120 small tokens (480 chars total, below 512 char threshold)
      for (let i = 0; i < 120; i += 1) {
        engine.emitDelta(sess.id, turnId, assistantMessageId, 'abcd');
      }
      // Emit 20 small thinking tokens
      for (let i = 0; i < 20; i += 1) {
        engine.emitThinkingDelta(sess.id, turnId, assistantMessageId, 'xy');
      }

      // Live subscribers received all 140 per-token deltas immediately with seq=0 and monotonic offsets
      expect(liveTokens.length).toBe(140);
      expect(liveTokens[0]?.seq).toBe(0);
      expect(liveTokens[0]?.event.type === 'turn.delta' ? liveTokens[0].event.offset : -1).toBe(0);
      expect(liveTokens[1]?.event.type === 'turn.delta' ? liveTokens[1].event.offset : -1).toBe(4);
      expect(liveTokens[119]?.event.type === 'turn.delta' ? liveTokens[119].event.offset : -1).toBe(119 * 4);
      expect(liveTokens[120]?.event.type === 'turn.thinking_delta' ? liveTokens[120].event.offset : -1).toBe(0);

      // SQLite has NOT written 140 rows yet (0 rows written while below 512 chars!)
      expect(sink.getCurrentSeq()).toBe(beforeSeq);

      // Reading session detail flushes coalesced deltas cleanly into ONLY 2 durable event rows (1 content + 1 thinking)
      const detail = sink.getSessionDetail(sess.id);
      expect(sink.getCurrentSeq()).toBe(beforeSeq + 2);
      const asst = detail?.messages.find((m) => m.id === assistantMessageId);
      expect(asst?.content).toBe('abcd'.repeat(120));
      expect(asst?.thinking).toBe('xy'.repeat(20));

      // Verify durable delta carries offset=0 for idempotent client-runtime merge
      const flushedContent = durableEvents.find((e) => e.event.type === 'turn.delta');
      expect(flushedContent?.event.type === 'turn.delta' ? flushedContent.event.offset : -1).toBe(0);
      expect(flushedContent?.event.type === 'turn.delta' ? flushedContent.event.delta.length : 0).toBe(480);

      // Crossing the 512-char threshold flushes automatically without timer wait
      const seqAfterFirstBatch = sink.getCurrentSeq();
      engine.emitDelta(sess.id, turnId, assistantMessageId, 'Z'.repeat(600));
      expect(sink.getCurrentSeq()).toBe(seqAfterFirstBatch + 1);
      const secondDetail = sink.getSessionDetail(sess.id);
      const asstAfter = secondDetail?.messages.find((m) => m.id === assistantMessageId);
      expect(asstAfter?.content).toBe('abcd'.repeat(120) + 'Z'.repeat(600));

      // P1-2: listMessages() and searchSessionsAndMessages() flush pending streaming deltas
      engine.emitDelta(sess.id, turnId, assistantMessageId, 'TAIL_TOKEN');
      const listed = sink.listMessages(sess.id);
      expect(listed.find((m) => m.id === assistantMessageId)?.content.endsWith('TAIL_TOKEN')).toBe(true);
      const found = sink.searchSessionsAndMessages('TAIL_TOKEN');
      expect(found.messages.length).toBe(1);

      // P1-2: rewindSessionMessages() flushes & purges pending deltas cleanly
      const uMsg = sink.listMessages(sess.id)[0]!;
      engine.emitDelta(sess.id, turnId, assistantMessageId, 'WILL_BE_REWOUND');
      const removed = sink.rewindSessionMessages(sess.id, uMsg.id);
      expect(removed).toBeGreaterThanOrEqual(0);
      expect(sink.flushStreamingDeltas()).toEqual([]);

      unsubLive();
      unsubDurable();
      engine.dispose();
    } finally {
      sink.close();
    }
  });

  test('acquireHomeSingleWriterLock supports same-process re-entrancy and blocks concurrent holders with holder PID', () => {
    const dir = createTempDir('gv-home-lock-');
    try {
      const first = acquireHomeSingleWriterLock(dir, { retryMs: 0 });
      const second = acquireHomeSingleWriterLock(dir, { retryMs: 0 });
      expect(existsSync(first.claimPath)).toBe(true);
      // P1-5: lock file is private mode 0600
      expect(statSync(first.lockPath).mode & 0o777).toBe(0o600);
      first.release();
      // Still held because refcount === 1
      expect(existsSync(first.claimPath)).toBe(true);
      second.release();
      expect(existsSync(first.claimPath)).toBe(false);

      // Simulate another live process holding the kernel SQLite BEGIN IMMEDIATE lock
      const externalDb = new Database(join(dir, 'owner.writer.sqlite'));
      try {
        externalDb.exec('PRAGMA journal_mode = MEMORY;');
        externalDb.exec('BEGIN IMMEDIATE;');
        writeFileSync(join(dir, 'owner.json'), JSON.stringify({ pid: 424242, claimedAt: 1_700_000_000_000 }), 'utf8');

        let caught: unknown;
        try {
          acquireHomeSingleWriterLock(dir, { retryMs: 0 });
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(HomeLockBusyError);
        const busyErr = caught as HomeLockBusyError;
        expect(busyErr.holderPid).toBe(424242);
        expect(busyErr.message).toContain('424242');
        expect(busyErr.message).toContain(dir);
      } finally {
        try { externalDb.exec('ROLLBACK;'); } catch { /* ignore */ }
        externalDb.close();
      }

      // Once external holder releases, acquiring succeeds immediately
      const recovered = acquireHomeSingleWriterLock(dir, { retryMs: 0 });
      recovered.release();

      // P1-5: non-busy filesystem error (file where dataDir directory should be) throws HomeLockUnavailableError
      const fileAsDir = join(dir, 'not-a-directory');
      writeFileSync(fileAsDir, 'x', 'utf8');
      expect(() => acquireHomeSingleWriterLock(fileAsDir, { retryMs: 0 })).toThrow(HomeLockUnavailableError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('EffectWorker enforces bounded cross-session concurrency, retries transient errors, and dead-letters/requeues failures', async () => {
    const sink = new EventSink(':memory:');
    const engine = new SessionEngine(sink);
    try {
      engine.configureOutboxWorker({ maxConcurrentEffects: 2, retryBaseMs: 0, retryMaxMs: 0 });
      const proj = engine.upsertProject({ name: 'conc', path: '/tmp/conc' });

      // 1. Bounded concurrency test across 5 sessions with deterministic deferred gates (zero sleeps)
      let inFlight = 0;
      let maxObservedInFlight = 0;
      const releases: Array<() => void> = [];
      let completedCount = 0;
      let resolveAllDone!: () => void;
      const allDone = new Promise<void>((r) => { resolveAllDone = r; });

      engine.setTurnExecutor(async (ctx) => {
        inFlight += 1;
        if (inFlight > maxObservedInFlight) maxObservedInFlight = inFlight;
        await new Promise<void>((resolve) => {
          releases.push(() => {
            inFlight -= 1;
            engine.settleTurnCompleted(ctx.session.id, ctx.turnId, ctx.assistantMessageId, `done:${ctx.prompt}`);
            completedCount += 1;
            if (completedCount === 5) resolveAllDone();
            resolve();
          });
        });
      });

      for (let i = 0; i < 5; i += 1) {
        const s = engine.createSession({ projectId: proj.id, title: `S${i}` });
        engine.sendMessage(s.id, `prompt-${i}`);
      }

      // Let microtasks schedule the first wave
      await Promise.resolve();
      await Promise.resolve();
      expect(maxObservedInFlight).toBe(2);
      expect(releases.length).toBe(2);

      // Drain waves deterministically
      while (completedCount < 5) {
        const nextRelease = releases.shift();
        if (nextRelease) nextRelease();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      }
      await allDone;
      expect(maxObservedInFlight).toBe(2);
      expect(engine.getOutboxWorkerStats().activeEffects).toBe(0);

      // 2. Transient retryable error succeeds on 3rd attempt
      let attempts = 0;
      let resolveRetrySuccess!: () => void;
      const retrySuccess = new Promise<void>((r) => { resolveRetrySuccess = r; });
      engine.setTurnExecutor(async (ctx) => {
        attempts += 1;
        if (attempts < 3) {
          throw Object.assign(new Error('transient lock'), { retryable: true });
        }
        engine.settleTurnCompleted(ctx.session.id, ctx.turnId, ctx.assistantMessageId, 'recovered-on-3');
        resolveRetrySuccess();
      });

      const retrySess = engine.createSession({ projectId: proj.id, title: 'Retry session' });
      engine.sendMessage(retrySess.id, 'try me');
      await retrySuccess;
      expect(attempts).toBe(3);
      expect(sink.listDeadLetterOutbox().length).toBe(0);

      // 3. Exhausted retryable error transitions to dead_letter and supports operator requeue
      let failAttempts = 0;
      let resolveDeadLetter!: () => void;
      const deadLettered = new Promise<void>((r) => { resolveDeadLetter = r; });
      const unsubDlq = sink.subscribe((env) => {
        if (env.event.type === 'turn.failed') resolveDeadLetter();
      });
      engine.setTurnExecutor(async () => {
        failAttempts += 1;
        throw Object.assign(new Error('persistent upstream 503'), { retryable: true });
      });

      const dlqSess = engine.createSession({ projectId: proj.id, title: 'DLQ session' });
      engine.sendMessage(dlqSess.id, 'will dead-letter');
      await deadLettered;
      unsubDlq();

      expect(failAttempts).toBe(3);
      const deadLetters = sink.listDeadLetterOutbox();
      expect(deadLetters.length).toBe(1);
      expect(deadLetters[0]?.lastError).toBe('persistent upstream 503');
      expect(deadLetters[0]?.deadLetteredAt).toBeGreaterThan(0);

      // recoverInterruptedWork() preserves dead_letter rows for operator inspection
      sink.recoverInterruptedWork();
      expect(sink.listDeadLetterOutbox().length).toBe(1);

      // P1-1: requeueDeadLetterOutbox() + drainOutbox() genuinely re-arms and completes the turn!
      let requeuedRan = false;
      let resolveRequeued!: () => void;
      const requeuedDone = new Promise<void>((r) => { resolveRequeued = r; });
      engine.setTurnExecutor(async (ctx) => {
        requeuedRan = true;
        engine.settleTurnCompleted(ctx.session.id, ctx.turnId, ctx.assistantMessageId, 'requeued-ok');
        resolveRequeued();
      });
      expect(sink.requeueDeadLetterOutbox(deadLetters[0]!.id)).toBe(true);
      expect(sink.listDeadLetterOutbox().length).toBe(0);
      await engine.drainOutbox();
      await requeuedDone;
      expect(requeuedRan).toBe(true);
      expect(sink.listMessages(dlqSess.id).some((m) => m.content === 'requeued-ok')).toBe(true);

      // P1-4: aborted retryable turn is NEVER re-queued as pending
      let abortTurnRuns = 0;
      let resolveAbortStart!: () => void;
      const abortStarted = new Promise<void>((r) => { resolveAbortStart = r; });
      engine.setTurnExecutor(async (ctx) => {
        abortTurnRuns += 1;
        resolveAbortStart();
        await new Promise<void>((_res, rej) => {
          ctx.signal.addEventListener('abort', () => {
            rej(Object.assign(new Error('aborted transient'), { retryable: true }));
          }, { once: true });
        });
      });
      const abortSess = engine.createSession({ projectId: proj.id, title: 'Abort session' });
      engine.sendMessage(abortSess.id, 'cancel me');
      await abortStarted;
      engine.cancelTurn(abortSess.id);
      await Promise.resolve();
      await Promise.resolve();
      expect(abortTurnRuns).toBe(1);
      expect(sink.claimPendingOutbox(8).length).toBe(0);
    } finally {
      engine.dispose();
      sink.close();
    }
  });

  test('encodeWebSocketMessage, WebSocketMessageAssembler, and WebSocketOutbox handle chunking and disk-spilled backpressure', async () => {
    const bigObj = { kind: 'event', payload: 'X'.repeat(WEBSOCKET_CHUNK_CHARS * 2 + 500) };
    const serialized = JSON.stringify(bigObj);
    const chunks = [...encodeWebSocketMessage(serialized)];
    expect(chunks.length).toBe(3);

    const assembler = new WebSocketMessageAssembler();
    expect(assembler.accept(JSON.parse(chunks[0]!))).toBeUndefined();
    expect(assembler.accept(JSON.parse(chunks[1]!))).toBeUndefined();
    const reassembled = assembler.accept(JSON.parse(chunks[2]!)) as typeof bigObj;
    expect(reassembled.payload.length).toBe(bigObj.payload.length);

    // Out-of-order chunk rejects and resets cleanly
    expect(() => assembler.accept({ type: 'chunk', id: 'bad', index: 2, final: false, data: 'abc' })).toThrow();

    // Disk-spilled backpressure + drain wakeup
    const delivered: string[] = [];
    let buffered = 10_000;
    let resolveDelivered!: () => void;
    const allDelivered = new Promise<void>((r) => { resolveDelivered = r; });
    const outbox = new WebSocketOutbox(
      {
        send: (data) => {
          delivered.push(data);
          if (delivered.length === 2) resolveDelivered();
          return data.length;
        },
        getBufferedAmount: () => buffered,
      },
      1024 * 1024,
      undefined,
      1024, // 1KB high-water mark so buffered=10_000 spills immediately
    );

    outbox.send(JSON.stringify({ seq: 1 }));
    outbox.send(JSON.stringify({ seq: 2 }));
    expect(outbox.getPendingBytes()).toBeGreaterThan(0);
    expect(delivered.length).toBe(0);

    // Free socket buffer and notify drain
    buffered = 0;
    outbox.notifyDrain();
    await allDelivered;
    expect(delivered).toEqual([JSON.stringify({ seq: 1 }), JSON.stringify({ seq: 2 })]);
    outbox.close();

    // Slow consumer exceeding maxPendingBytes gets closed with 1013 and onDropped count
    let closedCode: number | undefined;
    let droppedCount = 0;
    const tightOutbox = new WebSocketOutbox(
      {
        send: () => 1,
        close: (code) => { closedCode = code; },
        getBufferedAmount: () => 50_000,
      },
      128, // tiny 128-byte cap
      (count) => { droppedCount = count; },
      64,
    );
    tightOutbox.send('A'.repeat(100));
    tightOutbox.send('B'.repeat(100));
    expect(closedCode).toBe(1013);
    expect(droppedCount).toBeGreaterThan(0);
    // P2-6: sending after abort reports dropped count
    const droppedBefore = droppedCount;
    tightOutbox.send('after-abort');
    expect(droppedCount).toBe(1);
    expect(droppedBefore).toBeGreaterThan(0);
    tightOutbox.close();

    // P1-7: sweepStaleWebSocketOutboxes removes dead-PID directories and preserves live-PID directories
    const sweepRoot = createTempDir('gv-sweep-');
    try {
      const deadDir = join(sweepRoot, 'gv-ws-outbox-99999999-abc');
      const liveDir = join(sweepRoot, `gv-ws-outbox-${process.pid}-xyz`);
      mkdirSync(deadDir);
      mkdirSync(liveDir);
      expect(sweepStaleWebSocketOutboxes(sweepRoot)).toBe(1);
      expect(existsSync(deadDir)).toBe(false);
      expect(existsSync(liveDir)).toBe(true);
    } finally {
      rmSync(sweepRoot, { recursive: true, force: true });
    }
  });

  test('KernelWsHub memoizes fanout serialization in WeakMap, filters domains on live+replay, and reassembles chunked RPCs', async () => {
    const sink = new EventSink(':memory:');
    const registry = new ModuleRegistry(sink);
    await registry.register(defineModule({
      manifest: { id: 'test-echo', name: 'Test Echo', version: '1.0.0', description: 'echo', kind: 'core', capabilities: ['rpc'] },
      setup: (ctx) => {
        ctx.registerRpc({
          method: 'test.echoLen',
          riskClass: 'read',
          description: 'Echo text length',
          inputSchema: z.object({ text: z.string() }),
          handler: async (p) => ({ len: p.text.length }),
        });
      },
    }));

    const hub = new KernelWsHub(sink, registry);
    try {
      const c1Raw: string[] = [];
      const c2Raw: string[] = [];
      const c3Raw: string[] = [];
      const rpcResponses: unknown[] = [];

      const h1 = hub.attach({ send: () => {}, sendRaw: (s) => c1Raw.push(s) });
      const h2 = hub.attach({ send: () => {}, sendRaw: (s) => c2Raw.push(s) });
      const h3 = hub.attach({
        send: (f) => { if (f.kind === 'rpc.response') rpcResponses.push(f); },
        sendRaw: (s) => c3Raw.push(s),
      });

      await h1.onMessage(JSON.stringify({ kind: 'subscribe', sinceSeq: 0 }));
      await h2.onMessage(JSON.stringify({ kind: 'subscribe', sinceSeq: 0, domains: ['tools'] }));
      await h3.onMessage(JSON.stringify({ kind: 'subscribe', sinceSeq: 0, domains: ['turn'] }));

      // Commit an initial anchor event so `beforeSeq >= 1` triggers incremental replay rather than initial snapshot
      sink.commit([
        { event: { type: 'project.upserted', project: { id: 'p1', name: 'p1', path: '/tmp/p1', createdAt: 1, updatedAt: 1 } } },
      ]);
      c1Raw.length = 0;
      c2Raw.length = 0;
      c3Raw.length = 0;
      const beforeSeq = sink.getCurrentSeq();
      const metricsBefore = hub.getMetrics();
      sink.commit([
        {
          event: {
            type: 'turn.tool_call',
            sessionId: 's1',
            turnId: 't1',
            tool: { callId: 'c1', toolName: 'read', label: 'Read file', status: 'running', startedAt: Date.now() },
          },
          sessionId: 's1',
        },
      ]);

      // c1 (all) and c2 (tools) got it; c3 (turn-only) did NOT!
      expect(c1Raw.length).toBe(1);
      expect(c2Raw.length).toBe(1);
      expect(c3Raw.length).toBe(0);

      // WeakMap serialized once (1 miss) and hit cache for c2 (1 hit)
      const metrics = hub.getMetrics();
      expect(metrics.memoizedSerializationMisses - metricsBefore.memoizedSerializationMisses).toBe(1);
      expect(metrics.memoizedSerializationHits - metricsBefore.memoizedSerializationHits).toBe(1);
      expect(metrics.broadcastDeliveries - metricsBefore.broadcastDeliveries).toBe(2);

      // Domain-filtered replay on a late client
      const replayRaw: string[] = [];
      const h4 = hub.attach({ send: () => {}, sendRaw: (s) => replayRaw.push(s) });
      await h4.onMessage(JSON.stringify({ kind: 'subscribe', sinceSeq: beforeSeq, domains: ['turn'] }));
      expect(replayRaw.length).toBe(0);
      await h4.onMessage(JSON.stringify({ kind: 'subscribe', sinceSeq: beforeSeq, domains: ['tools'] }));
      expect(replayRaw.length).toBe(1);

      // Chunked >64KB inbound RPC request reassembles cleanly
      const hugeText = 'Q'.repeat(WEBSOCKET_CHUNK_CHARS + 1200);
      const rpcFrame = JSON.stringify({
        kind: 'rpc.request',
        requestId: 'req_big',
        method: 'test.echoLen',
        params: { text: hugeText },
      });
      const rpcChunks = [...encodeWebSocketMessage(rpcFrame)];
      expect(rpcChunks.length).toBeGreaterThan(1);
      for (const ch of rpcChunks) {
        await h3.onMessage(ch);
      }
      expect(rpcResponses.length).toBe(1);
      expect((rpcResponses[0] as { ok: boolean; result: { len: number } }).result.len).toBe(hugeText.length);

      // P0-1: reconnecting while streaming deltas are buffered MUST deliver seq in strictly ascending order
      const replayAnchor = sink.getCurrentSeq();
      sink.commit([
        {
          event: {
            type: 'turn.started',
            sessionId: 's_order',
            turnId: 't_order',
            userMessageId: 'u_order',
            assistantMessageId: 'a_order',
            driverId: 'native',
          },
          sessionId: 's_order',
        },
      ]);
      // Buffer a pending streaming delta (below 512 chars so it stays pending until readEventsSince flushes it)
      sink.emitStreamingDelta({
        type: 'turn.delta',
        sessionId: 's_order',
        turnId: 't_order',
        assistantMessageId: 'a_order',
        delta: 'buffered-tail',
      });
      const orderedSeqs: number[] = [];
      const hOrder = hub.attach({
        send: () => {},
        sendRaw: (s) => {
          const f = JSON.parse(s) as WsServerFrame;
          if (f.kind === 'event') orderedSeqs.push(f.envelope.seq);
        },
      });
      await hOrder.onMessage(JSON.stringify({ kind: 'subscribe', sessionId: 's_order', sinceSeq: replayAnchor }));
      expect(orderedSeqs.length).toBe(2);
      expect(orderedSeqs[0]!).toBeLessThan(orderedSeqs[1]!);

      // P2-4: unknown domain in WS subscribe returns structured error frame instead of silently dropping
      const errFrames: WsServerFrame[] = [];
      const hErr = hub.attach({ send: (f) => errFrames.push(f) });
      await hErr.onMessage(JSON.stringify({ kind: 'subscribe', domains: ['bogus_domain'] }));
      expect(errFrames.some((f) => f.kind === 'error' && f.code === 'INVALID_PARAMS')).toBe(true);
    } finally {
      hub.dispose();
      sink.close();
    }
  });
});
