import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { defineModule, WEBSOCKET_CHUNK_CHARS, type EventEnvelope, type WsServerFrame } from '@goodvibes/contracts';
import {
  acquireHomeSingleWriterLock,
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
import { framesOf } from './ws-transport.ts';

function createTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

const inChunks = (message: string): string[] => Array.from(framesOf(message, () => WEBSOCKET_CHUNK_CHARS), ({ text }) => text);

describe('Spine durability, outbox worker, home lock & WS transport', () => {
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

      // Live subscribers received first token immediately (zero TTFT) and micro-coalesced subsequent tokens (>= 256 chars)
      // and got the rest of the text before the thinking that came after it
      expect(liveTokens.length).toBe(4);
      expect(liveTokens[0]?.seq).toBe(0);
      expect(liveTokens[0]?.event.type === 'turn.delta' ? liveTokens[0].event.offset : -1).toBe(0);
      expect(liveTokens[0]?.event.type === 'turn.delta' ? liveTokens[0].event.delta : '').toBe('abcd');
      expect(liveTokens[1]?.event.type === 'turn.delta' ? liveTokens[1].event.offset : -1).toBe(4);
      expect(liveTokens[1]?.event.type === 'turn.delta' ? liveTokens[1].event.delta.length : 0).toBe(256);
      expect(liveTokens[2]?.event.type === 'turn.delta' ? liveTokens[2].event.offset : -1).toBe(260);
      expect(liveTokens[2]?.event.type === 'turn.delta' ? liveTokens[2].event.delta.length : 0).toBe(220);
      expect(liveTokens[3]?.event.type === 'turn.thinking_delta' ? liveTokens[3].event.offset : -1).toBe(0);
      expect(liveTokens[3]?.event.type === 'turn.thinking_delta' ? liveTokens[3].event.delta : '').toBe('xy');

      // SQLite has NOT written 140 rows yet (0 rows written while below 512 chars!)
      expect(sink.getCurrentSeq()).toBe(beforeSeq);

      // Reading session detail flushes remaining live deltas and commits ONLY 2 durable event rows (1 content + 1 thinking)
      const detail = sink.getSessionDetail(sess.id);
      expect(sink.getCurrentSeq()).toBe(beforeSeq + 2);
      const asst = detail?.messages.find((m) => m.id === assistantMessageId);
      expect(asst?.content).toBe('abcd'.repeat(120));
      expect(asst?.thinking).toBe('xy'.repeat(20));

      // Reconstructed live text and thinking match full transcripts with far fewer frames than 140
      const liveTextJoined = liveTokens
        .filter((e): e is EventEnvelope & { event: Extract<EventEnvelope['event'], { type: 'turn.delta' }> } => e.event.type === 'turn.delta')
        .map((e) => e.event.delta)
        .join('');
      const liveThinkingJoined = liveTokens
        .filter((e): e is EventEnvelope & { event: Extract<EventEnvelope['event'], { type: 'turn.thinking_delta' }> } => e.event.type === 'turn.thinking_delta')
        .map((e) => e.event.delta)
        .join('');
      expect(liveTextJoined).toBe('abcd'.repeat(120));
      expect(liveThinkingJoined).toBe('xy'.repeat(20));
      expect(liveTokens.length).toBeLessThan(10);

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
      engine['maxConcurrentEffects'] = 2;
      engine['outboxRetryBaseMs'] = 0;
      const proj = engine.upsertProject({ name: 'conc', path: '/tmp/conc' });

      // 1. Of the replies nobody typed a message for 2 run at a time; one to a person begins at once, whatever runs or waits
      const person = engine.createSession({ projectId: proj.id, title: 'Person' });
      const answered = new Promise<void>((resolve) => {
        const stop = sink.subscribe(({ event }) => {
          if (event.type !== 'turn.completed' || event.sessionId !== person.id) return;
          stop();
          resolve();
        });
      });
      let inFlight = 0;
      let maxObservedInFlight = 0;
      const releases: Array<() => void> = [];
      let completedCount = 0;
      let resolveAllDone!: () => void;
      const allDone = new Promise<void>((r) => { resolveAllDone = r; });

      engine.setTurnExecutor(async (ctx) => {
        if (ctx.session.id === person.id) return;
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
        engine.sendMessage(s.id, `prompt-${i}`, { explicitOwnerTurn: false });
      }
      engine.sendMessage(person.id, 'And now?');
      await answered;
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
      for (let turns = 0; turns < 100 && engine.getOutboxWorkerStats().activeEffects > 0; turns += 1) await Promise.resolve();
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

  test('WebSocketMessageAssembler and WebSocketOutbox handle chunking and disk-spilled backpressure', async () => {
    const bigObj = { kind: 'event', payload: 'X'.repeat(WEBSOCKET_CHUNK_CHARS * 2 + 500) };
    const serialized = JSON.stringify(bigObj);
    const chunks = inChunks(serialized);
    expect(chunks.length).toBe(3);

    const assembler = new WebSocketMessageAssembler();
    expect(assembler.accept(JSON.parse(chunks[0]!))).toBeUndefined();
    expect(assembler.accept(JSON.parse(chunks[1]!))).toBeUndefined();
    const reassembled = assembler.accept(JSON.parse(chunks[2]!)) as typeof bigObj;
    expect(reassembled.payload.length).toBe(bigObj.payload.length);

    // Out-of-order chunk rejects and resets cleanly
    expect(() => assembler.accept({ type: 'chunk', id: 'bad', index: 2, final: false, data: 'abc' })).toThrow();
    // A-R6 #6.2: empty chunk id is rejected cleanly
    expect(() => assembler.accept({ type: 'chunk', id: '', index: 0, final: true, data: '{}' })).toThrow();

    // Disk-spilled backpressure + drain wakeup
    const delivered: string[] = [];
    let buffered = 10_000;
    let resolveDelivered!: () => void;
    const allDelivered = new Promise<void>((r) => { resolveDelivered = r; });
    const messages = Array.from({ length: 40 }, (_, seq) => JSON.stringify({ seq, text: 'für 日本 '.repeat(seq * 20) }));
    const folder = createTempDir('gv-unread-');
    const outbox = new WebSocketOutbox(
      {
        send: (data) => {
          delivered.push(data);
          if (delivered.length === messages.length) resolveDelivered();
          return data.length;
        },
        getBufferedAmount: () => buffered,
      },
      // So much of it waits in memory, the rest on the disk, or in memory as well where the folder is in memory itself.
      { folder, mostInMemory: 15_000, highWaterBytes: 1024 },
    );

    for (const message of messages) outbox.send(message);
    expect(delivered.length).toBe(0);

    // Free socket buffer and notify drain
    buffered = 0;
    outbox.notifyDrain();
    await allDelivered;
    expect(delivered).toEqual(messages);
    outbox.close();
    expect(readdirSync(folder)).toEqual([]);
    rmSync(folder, { recursive: true, force: true });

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

  test('a client on a slow line is never closed, is sent no more than it reads, and gets every event once and in order', async () => {
    const sink = new EventSink(':memory:');
    const hub = new KernelWsHub(sink, new ModuleRegistry(sink));
    try {
      const commit = (n: number): void => {
        sink.commit([{ event: { type: 'fleet.removed', nodeId: `${n}-${'x'.repeat(4000)}` } }]);
      };
      commit(0);
      const onTheLine: string[] = [];
      let isClosed = false;
      const outbox = new WebSocketOutbox(
        { send: (data) => { onTheLine.push(data); return data.length; }, close: () => { isClosed = true; } },
        { onRoom: () => handlers.onRoom() },
      );
      const handlers = hub.attach({
        send: (frame) => outbox.send(JSON.stringify(frame)),
        sendRaw: (serialized) => outbox.send(serialized),
        hasRoom: () => outbox.hasRoom(),
        goByReads: () => outbox.goByReads(),
      });
      const firstSeq = sink.getCurrentSeq();
      await handlers.onMessage(JSON.stringify({ kind: 'subscribe', sinceSeq: firstSeq, readReports: true }));

      // 2 MB while the client reads nothing
      const events = 500;
      for (let n = 1; n <= events; n += 1) commit(n);
      const unread = onTheLine.join('').length;
      expect(unread).toBeLessThan(100_000);

      const seqs: number[] = [];
      const pieces = new WebSocketMessageAssembler();
      let read = 0;
      for (let turns = 0; seqs.length < events && turns < 200_000; turns += 1) {
        const text = onTheLine.shift();
        if (text === undefined) {
          // The rest is read from the log meanwhile
          await new Promise((resolve) => setImmediate(resolve));
          continue;
        }
        read += text.length;
        const frame = pieces.accept(JSON.parse(text)) as WsServerFrame | undefined;
        if (frame?.kind === 'event') seqs.push(frame.envelope.seq);
        outbox.clientHasRead(read);
      }
      expect(seqs).toEqual(Array.from({ length: events }, (_, i) => firstSeq + 1 + i));
      expect(isClosed).toBe(false);

      // It reads along again
      commit(events + 1);
      await new Promise((resolve) => setImmediate(resolve));
      expect(onTheLine.join('')).toContain(`"nodeId":"${events + 1}-`);
      outbox.close();
    } finally {
      hub.dispose();
      sink.close();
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
      const rpcChunks = inChunks(rpcFrame);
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

      // P1-2: zero-length non-final WebSocket chunk DoS rejected cleanly
      const dosErrFrames: WsServerFrame[] = [];
      const hDos = hub.attach({ send: (f) => dosErrFrames.push(f) });
      await hDos.onMessage(JSON.stringify({ type: 'chunk', id: 'dos1', index: 0, final: false, data: '' }));
      expect(dosErrFrames.some((f) => f.kind === 'error' && f.code === 'INVALID_FRAME')).toBe(true);
    } finally {
      hub.dispose();
      sink.close();
    }
  });

  test('hardening: forkSession overrides, crash recovery, readEventsSince(0) pruning, idempotency scoping, and retry delta offset reset', async () => {
    const sink = new EventSink(':memory:');
    const engine = new SessionEngine(sink);
    const registry = new ModuleRegistry(sink);
    try {
      const proj = engine.upsertProject({ name: 'hardening', path: '/tmp/hardening' });
      const sess = engine.createSession({ projectId: proj.id, title: 'Origin' });

      // 1. forkSession propagates sessionOverrides including monotonic turnInputParty='other' & permissionMode='ask'
      engine.setSessionOverrides(sess.id, {
        permissionMode: 'ask',
        turnInputParty: { party: 'other', who: 'remote:peer' },
      });
      const forked = await engine.forkSession(sess.id);
      expect(engine.getSessionOverrides(forked.id)?.permissionMode).toBe('ask');
      expect(engine.getSessionOverrides(forked.id)?.turnInputParty).toEqual({ party: 'other', who: 'remote:peer' });

      // 2. A settled turn
      const started = engine.sendMessage(sess.id, 'first try');
      const turnId = started.turnId!;
      const assistantMsg = sink.listMessages(sess.id).find((m) => m.role === 'assistant')!;
      engine.emitDelta(sess.id, turnId, assistantMsg.id, 'an answer');
      sink.flushStreamingDeltas();
      engine.settleTurnCompleted(sess.id, turnId, assistantMsg.id, 'an answer');

      // 3. resetAssistantMessageForRetry resets deltaOffsets so attempt 2 starts at offset 0
      sink.resetAssistantMessageForRetry(sess.id, turnId, 'u_retry', assistantMsg.id, 'native');
      const liveOffsets: number[] = [];
      const unsubLive = sink.subscribeLiveDelta((env) => {
        if (env.event.type === 'turn.delta' && env.event.assistantMessageId === assistantMsg.id) {
          liveOffsets.push(env.event.offset ?? -1);
        }
      });
      sink.emitStreamingDelta({
        type: 'turn.delta',
        sessionId: sess.id,
        turnId,
        assistantMessageId: assistantMsg.id,
        delta: 'attempt-2-text',
      });
      unsubLive();
      expect(liveOffsets).toEqual([0]);

      // 4. readEventsSince rejects negative sinceSeq and detects pruned history when sinceSeq === 0
      expect(sink.readEventsSince(-1).gap).toBe(true);
      sink.db.query('DELETE FROM events WHERE seq = 1').run();
      expect(sink.readEventsSince(0).gap).toBe(true);

      // 5. ModuleRegistry idempotency scopes by principal + params and coalesces concurrent in-flight requests
      let handlerCalls = 0;
      let releaseCall!: () => void;
      const idemModule = defineModule({
        manifest: {
          id: 'mod-idem-scope',
          name: 'Idem Scope',
          version: '1.0.0',
          kind: 'plugin',
          description: 'Idem scope test',
          capabilities: ['idem'],
        },
        setup(ctx) {
          ctx.registerRpc({
            method: 'idem.op',
            riskClass: 'write',
            description: 'Async op',
            inputSchema: z.object({ val: z.string() }),
            async handler({ val }) {
              handlerCalls += 1;
              if (handlerCalls === 1) {
                await new Promise<void>((resolve) => { releaseCall = resolve; });
              }
              return { val, call: handlerCalls };
            },
          });
        },
      });
      await registry.register(idemModule);
      const p1 = registry.invoke('idem.op', { val: 'a' }, 'k1', undefined, 'owner');
      const p2 = registry.invoke('idem.op', { val: 'a' }, 'k1', undefined, 'owner');
      releaseCall();
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1.ok && r2.ok).toBe(true);
      expect(handlerCalls).toBe(1);
      // Same idempotencyKey with different principal MUST NOT replay owner's response
      const rOther = await registry.invoke('idem.op', { val: 'a' }, 'k1', undefined, 'device:d2');
      expect(rOther.ok).toBe(true);
      expect(handlerCalls).toBe(2);
      // Same idempotencyKey with different params MUST NOT replay previous params' response
      const rDiffParams = await registry.invoke('idem.op', { val: 'b' }, 'k1', undefined, 'owner');
      expect(rDiffParams.ok).toBe(true);
      expect(handlerCalls).toBe(3);
      // An answer too large to be written down comes again as well, and after a restart the call is still not done twice
      const large = { val: 'x'.repeat(70_000) };
      const first = await registry.invoke('idem.op', large, 'k2');
      expect(first.ok).toBe(true);
      expect(await registry.invoke('idem.op', large, 'k2')).toEqual(first);
      const restarted = new ModuleRegistry(sink);
      await restarted.register(idemModule);
      expect(await restarted.invoke('idem.op', large, 'k2')).toMatchObject({ ok: false, code: 'DONE_ALREADY' });
      expect(handlerCalls).toBe(4);

      // 6. A-R5 #4: Crash recovery (`recoverInterruptedWork`) settles interrupted streaming messages with what they had
      const crashProj = engine.upsertProject({ name: 'Crash Recovery', path: '/tmp/crash-recovery' });
      const crashSess = engine.createSession({ projectId: crashProj.id, title: 'Crash Session' });
      const beforeCrashSeq = sink.getCurrentSeq();
      sink.commit([
        {
          sessionId: crashSess.id,
          event: {
            type: 'turn.started',
            sessionId: crashSess.id,
            turnId: 't_crash_1',
            userMessageId: 'u_crash_1',
            assistantMessageId: 'a_crash_1',
            driverId: 'native',
          },
        },
        {
          sessionId: crashSess.id,
          event: {
            type: 'turn.delta',
            sessionId: crashSess.id,
            turnId: 't_crash_1',
            assistantMessageId: 'a_crash_1',
            delta: 'half an ',
            offset: 0,
          },
        },
        {
          sessionId: crashSess.id,
          event: {
            type: 'turn.delta',
            sessionId: crashSess.id,
            turnId: 't_crash_1',
            assistantMessageId: 'a_crash_1',
            delta: 'answer',
            offset: 'half an '.length,
          },
        },
        {
          sessionId: crashSess.id,
          event: {
            type: 'turn.thinking_delta',
            sessionId: crashSess.id,
            turnId: 't_crash_1',
            assistantMessageId: 'a_crash_1',
            delta: 'a thought',
            offset: 0,
          },
        },
      ]);
      sink.recoverInterruptedWork();
      const recoveredMsg = sink.listMessages(crashSess.id).find((m) => m.id === 'a_crash_1');
      expect(recoveredMsg?.content).toContain('half an answer');
      expect(recoveredMsg?.thinking).toBe('a thought');
      const crashEvents = sink.readEventsSince(beforeCrashSeq, crashSess.id).events;
      const cancelledEv = crashEvents.find((e) => e.event.type === 'turn.cancelled');
      expect(cancelledEv?.event.type === 'turn.cancelled' ? cancelledEv.event.partialContent : '').toContain('half an answer');

      // 7. A-R6 #2 Path A: a transient retry starts the answer over
      engine['maxConcurrentEffects'] = 2;
      engine['outboxRetryBaseMs'] = 0;
      const retrySess = engine.createSession({ projectId: proj.id, title: 'Retry', driverId: 'codex' });
      let retryAttempts = 0;
      let resolveRetryDone!: () => void;
      const retryDone = new Promise<void>((r) => { resolveRetryDone = r; });
      engine.setTurnExecutor(async (ctx) => {
        retryAttempts += 1;
        if (retryAttempts === 1) {
          engine.emitDelta(ctx.session.id, ctx.turnId, ctx.assistantMessageId, 'out of the first try');
          sink.flushStreamingDeltas();
          throw Object.assign(new Error('transient upstream reset'), { retryable: true });
        }
        engine.settleTurnCompleted(ctx.session.id, ctx.turnId, ctx.assistantMessageId, 'clean-retry-result');
        resolveRetryDone();
      });
      engine.sendMessage(retrySess.id, 'trigger retry');
      await retryDone;
      expect(retryAttempts).toBe(2);
      expect(sink.listMessages(retrySess.id).find((m) => m.role === 'assistant')?.content).toBe('clean-retry-result');

      // A-R6 #6.1 + D-R5 #9: fleet_nodes.driver_id persists across completed, cancelled, and failed settlements, and autonomyLevel override round-trips
      engine.setSessionOverrides(retrySess.id, { autonomyLevel: 'medium' });
      expect(engine.getSessionOverrides(retrySess.id)?.autonomyLevel).toBe('medium');
      const fleetAfterCompleted = sink.db.query<{ driver_id: string | null }, [string]>(
        'SELECT driver_id FROM fleet_nodes WHERE id = ?',
      ).get(`session:${retrySess.id}`);
      expect(fleetAfterCompleted?.driver_id).toBe('codex');

      engine.setTurnExecutor(async () => {});
      const cancelFleetSess = engine.createSession({ projectId: proj.id, title: 'Cancel Fleet', driverId: 'claude-code' });
      const cancelStarted = engine.sendMessage(cancelFleetSess.id, 'cancel fleet test');
      const cancelAsst = sink.listMessages(cancelFleetSess.id).find((m) => m.role === 'assistant')!;
      engine.settleTurnCancelled(cancelFleetSess.id, cancelStarted.turnId!, cancelAsst.id, 'partial');
      const fleetAfterCancelled = sink.db.query<{ driver_id: string | null }, [string]>(
        'SELECT driver_id FROM fleet_nodes WHERE id = ?',
      ).get(`session:${cancelFleetSess.id}`);
      expect(fleetAfterCancelled?.driver_id).toBe('claude-code');

      const failFleetSess = engine.createSession({ projectId: proj.id, title: 'Fail Fleet', driverId: 'opencode' });
      const failStarted = engine.sendMessage(failFleetSess.id, 'fail fleet test');
      const failAsst = sink.listMessages(failFleetSess.id).find((m) => m.role === 'assistant')!;
      engine.settleTurnFailed(failFleetSess.id, failStarted.turnId!, failAsst.id, 'boom');
      const fleetAfterFailed = sink.db.query<{ driver_id: string | null }, [string]>(
        'SELECT driver_id FROM fleet_nodes WHERE id = ?',
      ).get(`session:${failFleetSess.id}`);
      expect(fleetAfterFailed?.driver_id).toBe('opencode');

      // 8. A-R8 #1 & #5: deleted-session settle never resurrects fleet_nodes, late emitDelta is ignored,
      // and invalid-anchor rewindSessionMessages does not corrupt deltaOffsets for active streaming messages
      const zSess = engine.createSession({ projectId: proj.id, title: 'Zombie Guard' });
      const zTurn = engine.sendMessage(zSess.id, 'zombie guard');
      const zTurnId = zTurn.turnId!;
      const zAsst = sink.listMessages(zSess.id).find((m) => m.role === 'assistant')!;
      engine.emitDelta(zSess.id, zTurnId, zAsst.id, 'hello ');
      // Invalid anchor rewind throws and leaves delta offset intact so subsequent delta stays contiguous
      expect(() => sink.rewindSessionMessages(zSess.id, 'nonexistent_anchor')).toThrow(/no longer in the chat/);
      engine.emitDelta(zSess.id, zTurnId, zAsst.id, 'world');
      sink.flushStreamingDeltas();
      const zMsg = sink.listMessages(zSess.id).find((m) => m.id === zAsst.id);
      expect(zMsg?.content).toBe('hello world');
      // Delete the session mid-turn; late deltas and settles must be ignored and must not recreate fleet_nodes
      engine.deleteSession(zSess.id);
      engine.emitDelta(zSess.id, zTurnId, zAsst.id, 'zombie-delta');
      engine.emitThinkingDelta(zSess.id, zTurnId, zAsst.id, 'zombie-thinking');
      engine.settleTurnCompleted(zSess.id, zTurnId, zAsst.id, 'zombie-final');
      engine.settleTurnCancelled(zSess.id, zTurnId, zAsst.id, 'zombie-cancel');
      engine.settleTurnFailed(zSess.id, zTurnId, zAsst.id, 'zombie-fail');
      sink.flushStreamingDeltas();
      const zombieFleet = sink.db.query<{ id: string }, [string]>(
        'SELECT id FROM fleet_nodes WHERE id = ?',
      ).get(`session:${zSess.id}`);
      expect(zombieFleet).toBeNull();
      // Settled turn ignores late emitDelta / emitThinkingDelta
      const settledSess = engine.createSession({ projectId: proj.id, title: 'Settled Guard' });
      const sTurn = engine.sendMessage(settledSess.id, 'finish me');
      const sAsst = sink.listMessages(settledSess.id).find((m) => m.role === 'assistant')!;
      engine.settleTurnCompleted(settledSess.id, sTurn.turnId!, sAsst.id, 'done-text');
      engine.emitDelta(settledSess.id, sTurn.turnId!, sAsst.id, 'LATE_LEAK');
      engine.emitThinkingDelta(settledSess.id, sTurn.turnId!, sAsst.id, 'LATE_THINK');
      sink.flushStreamingDeltas();
      const settledMsg = sink.listMessages(settledSess.id).find((m) => m.id === sAsst.id);
      expect(settledMsg?.content).toBe('done-text');
      expect(settledMsg?.thinking ?? '').not.toContain('LATE_THINK');

      // 8d. A-R9 #3 & G-R6 #4 & C-R9 #7: rewindSessionMessages emits session.rewound (advancing cursor + supporting clearAll) and setProviderDriver enforces vendor compatibility
      const rwEvSess = engine.createSession({ projectId: proj.id, title: 'Rewind Event Session' });
      const rwT1 = engine.sendMessage(rwEvSess.id, 'first');
      const rwAsst1 = sink.listMessages(rwEvSess.id).find((m) => m.role === 'assistant')!;
      engine.settleTurnCompleted(rwEvSess.id, rwT1.turnId!, rwAsst1.id, 'ans1');
      const rwT2 = engine.sendMessage(rwEvSess.id, 'second');
      const rwAsst2 = sink.listMessages(rwEvSess.id).filter((m) => m.role === 'assistant').at(-1)!;
      engine.settleTurnCompleted(rwEvSess.id, rwT2.turnId!, rwAsst2.id, 'ans2');
      const seqBeforeRewind = sink.getCurrentSeq();
      const removedTail = sink.rewindSessionMessages(rwEvSess.id, rwAsst1.id);
      expect(removedTail).toBe(2);
      expect(sink.getCurrentSeq()).toBeGreaterThan(seqBeforeRewind);
      const replayAfter = sink.readEventsSince(seqBeforeRewind, rwEvSess.id);
      expect(replayAfter.events.some((e) => e.event.type === 'session.rewound' && e.event.upToMessageId === rwAsst1.id && e.event.removedCount === 2)).toBe(true);
      expect(sink.listMessages(rwEvSess.id).length).toBe(2);
      // clearAll rewind removes all remaining messages and emits clearAll: true
      const seqBeforeClear = sink.getCurrentSeq();
      const removedAll = sink.rewindSessionMessages(rwEvSess.id, null);
      expect(removedAll).toBe(2);
      expect(sink.listMessages(rwEvSess.id).length).toBe(0);
      const replayClear = sink.readEventsSince(seqBeforeClear, rwEvSess.id);
      expect(replayClear.events.some((e) => e.event.type === 'session.rewound' && e.event.clearAll === true && e.event.removedCount === 2)).toBe(true);
      // setProviderDriver rejects cross-vendor & prototype keys and canonicalizes aliases
      expect(() => engine.setProviderDriver('openai', 'claude-code')).toThrow(/incompatible/i);
      expect(() => engine.setProviderDriver('__proto__', 'codex')).toThrow(/Invalid provider key/i);
      const provMap = engine.setProviderDriver('OpenAI-Codex', 'codex');
      expect(provMap['openai']).toBe('codex');

      // 9. EventSink.commit throws cleanly after close()
      sink.close();
      expect(() => sink.commit([{
        event: {
          type: 'settings.updated',
          permissionMode: 'ask',
          defaultDriver: 'native',
          providerDrivers: {},
        },
      }])).toThrow(/closed/i);
    } finally {
      engine.dispose();
      if (!sink.isClosed()) sink.close();
    }
  });
});
