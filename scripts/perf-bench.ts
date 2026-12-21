import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { EventEnvelope, WsClientFrame, WsServerFrame } from '@goodvibes/contracts';
import { startDaemon, type RunningDaemon } from '../apps/daemon/src/server.ts';

const BUDGETS = {
  cliVersionMedianMs: 50,
  daemonColdStartMedianMs: 250,
  wsRpcP95Ms: 15,
  streamingDrainMs: 150,
  streamingPostFlushMs: 50,
} as const;

const CLI_RUNS = 5;
const DAEMON_BOOT_RUNS = 3;
const WS_RPC_ITERATIONS_PER_METHOD = 25;
const WS_RPC_METHODS = ['shell.snapshot', 'autonomy.get', 'daemon.perf.metrics'] as const;
const STREAM_TOKENS = 500;
const STREAM_SUBSCRIBERS = 3;

type BunWebSocketConstructor = new (
  url: string,
  options: { readonly headers: Readonly<Record<string, string>> },
) => WebSocket;

function openBunWebSocket(url: string, headers: Readonly<Record<string, string>>): WebSocket {
  const rawCtor: unknown = Reflect.get(globalThis, 'WebSocket');
  const WsCtor = rawCtor as BunWebSocketConstructor;
  return new WsCtor(url, { headers });
}

function waitForWsOpen(ws: WebSocket): Promise<void> {
  if (ws.readyState === WebSocket.OPEN) return Promise.resolve();
  return new Promise<void>((resolveOpen, rejectOpen) => {
    const onOpen = (): void => {
      ws.removeEventListener('error', onError);
      resolveOpen();
    };
    const onError = (): void => {
      ws.removeEventListener('open', onOpen);
      rejectOpen(new Error('WebSocket failed to open'));
    };
    ws.addEventListener('open', onOpen, { once: true });
    ws.addEventListener('error', onError, { once: true });
  });
}

function waitForWsFrame(
  ws: WebSocket,
  predicate: (frame: WsServerFrame) => boolean,
  timeoutMs = 5000,
): Promise<WsServerFrame> {
  return new Promise<WsServerFrame>((resolveFrame, rejectFrame) => {
    const timer = setTimeout(() => {
      cleanup();
      rejectFrame(new Error(`Timed out after ${timeoutMs}ms waiting for matching WebSocket frame`));
    }, timeoutMs);

    const onMessage = (ev: MessageEvent): void => {
      try {
        const parsed = JSON.parse(String(ev.data)) as WsServerFrame;
        if (predicate(parsed)) {
          cleanup();
          resolveFrame(parsed);
        }
      } catch {
        // Ignore malformed non-JSON frames
      }
    };

    const onClose = (ev: CloseEvent): void => {
      cleanup();
      rejectFrame(new Error(`WebSocket closed (${ev.code}: ${ev.reason}) before matching frame arrived`));
    };

    const cleanup = (): void => {
      clearTimeout(timer);
      ws.removeEventListener('message', onMessage);
      ws.removeEventListener('close', onClose);
    };

    ws.addEventListener('message', onMessage);
    ws.addEventListener('close', onClose, { once: true });
  });
}

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return sorted[rank] ?? 0;
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] ?? 0;
  return ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

function fmtMs(ms: number): string {
  return `${ms.toFixed(2)} ms`;
}

function reconstructTextDeltas(envelopes: readonly EventEnvelope[]): string {
  let out = '';
  for (const env of envelopes) {
    if (env.event.type !== 'turn.delta') continue;
    const offset = env.event.offset;
    if (offset === undefined || offset === out.length) {
      out += env.event.delta;
    } else if (offset < out.length) {
      if (offset + env.event.delta.length > out.length) {
        out += env.event.delta.slice(out.length - offset);
      }
    } else if (env.seq > 0) {
      out += env.event.delta;
    }
  }
  return out;
}

interface BenchRow {
  readonly name: string;
  readonly measured: string;
  readonly budget: string;
  readonly ok: boolean;
  readonly detail?: string;
}

async function runCliVersionBench(
  repoRoot: string,
  isolatedEnv: Record<string, string>,
): Promise<{ readonly samplesMs: readonly number[]; readonly medianMs: number }> {
  const cliEntry = resolve(repoRoot, 'apps/cli/src/index.ts');
  const samplesMs: number[] = [];

  for (let i = 0; i < CLI_RUNS; i += 1) {
    const t0 = performance.now();
    const proc = Bun.spawnSync([process.execPath, cliEntry, '--version'], {
      cwd: repoRoot,
      env: isolatedEnv,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const elapsed = performance.now() - t0;
    if (proc.exitCode !== 0) {
      const stderr = new TextDecoder().decode(proc.stderr).trim();
      throw new Error(`CLI --version failed (exit ${proc.exitCode}): ${stderr}`);
    }
    const stdout = new TextDecoder().decode(proc.stdout).trim();
    if (!stdout.startsWith('goodvibes ')) {
      throw new Error(`Unexpected CLI --version stdout: "${stdout}"`);
    }
    samplesMs.push(elapsed);
  }

  return { samplesMs, medianMs: median(samplesMs) };
}

async function runDaemonColdStartBench(
  tempRoot: string,
): Promise<{ readonly samplesMs: readonly number[]; readonly medianMs: number }> {
  const samplesMs: number[] = [];

  for (let i = 0; i < DAEMON_BOOT_RUNS; i += 1) {
    const dataDir = join(tempRoot, `daemon-boot-${i}`);
    mkdirSync(dataDir, { recursive: true });
    let daemon: RunningDaemon | null = null;
    try {
      const t0 = performance.now();
      daemon = await startDaemon({
        host: '127.0.0.1',
        port: 0,
        dataDir,
        dbPath: join(dataDir, 'goodvibes.db'),
        writeDiscoveryFile: false,
        enforceSingleWriter: false,
      });
      const res = await fetch(`${daemon.url}/health`);
      if (res.status !== 200) {
        throw new Error(`Daemon /health returned HTTP ${res.status}`);
      }
      await res.text();
      const elapsed = performance.now() - t0;
      samplesMs.push(elapsed);
    } finally {
      if (daemon) {
        await daemon.stop();
      }
    }
  }

  return { samplesMs, medianMs: median(samplesMs) };
}

async function runWsRpcBench(
  daemon: RunningDaemon,
): Promise<ReadonlyMap<string, { readonly p50Ms: number; readonly p95Ms: number; readonly maxMs: number }>> {
  const ws = openBunWebSocket(daemon.wsUrl, {
    authorization: `Bearer ${daemon.token}`,
  });
  await waitForWsOpen(ws);

  const results = new Map<string, { readonly p50Ms: number; readonly p95Ms: number; readonly maxMs: number }>();
  let reqSeq = 0;

  try {
    // Warm one call per method so lazy JIT/SQLite prepared statements reflect steady-state hot path
    for (const method of WS_RPC_METHODS) {
      const requestId = `warm-${++reqSeq}`;
      const respP = waitForWsFrame(
        ws,
        (f) => f.kind === 'rpc.response' && f.requestId === requestId,
      );
      const frame: WsClientFrame = { kind: 'rpc.request', requestId, method, params: {} };
      ws.send(JSON.stringify(frame));
      const resp = await respP;
      if (resp.kind !== 'rpc.response' || !resp.ok) {
        throw new Error(`Warmup WS RPC ${method} failed`);
      }
    }

    for (const method of WS_RPC_METHODS) {
      const samples: number[] = [];
      for (let i = 0; i < WS_RPC_ITERATIONS_PER_METHOD; i += 1) {
        const requestId = `bench-${method}-${++reqSeq}`;
        const respP = waitForWsFrame(
          ws,
          (f) => f.kind === 'rpc.response' && f.requestId === requestId,
        );
        const t0 = performance.now();
        const frame: WsClientFrame = { kind: 'rpc.request', requestId, method, params: {} };
        ws.send(JSON.stringify(frame));
        const resp = await respP;
        const elapsed = performance.now() - t0;
        if (resp.kind !== 'rpc.response' || !resp.ok) {
          throw new Error(`WS RPC ${method} returned error: ${JSON.stringify(resp)}`);
        }
        samples.push(elapsed);
      }
      results.set(method, {
        p50Ms: percentile(samples, 0.5),
        p95Ms: percentile(samples, 0.95),
        maxMs: Math.max(...samples),
      });
    }
  } finally {
    ws.close();
  }

  return results;
}

interface StreamingSubscriberState {
  readonly ws: WebSocket;
  readonly envelopes: EventEnvelope[];
  readonly donePromise: Promise<void>;
}

async function runStreamingFanoutBench(daemon: RunningDaemon): Promise<{
  readonly totalDrainMs: number;
  readonly postFlushDrainMs: number;
  readonly duplicateDurableFullBodies: number;
  readonly totalDurableAcks: number;
  readonly totalLiveDeltas: number;
  readonly textExactMatch: boolean;
}> {
  const proj = daemon.engine.upsertProject({
    name: 'perf-bench-stream',
    path: daemon.dataDir,
  });
  const sess = daemon.engine.createSession({
    projectId: proj.id,
    title: 'Perf Bench 500-token Fanout',
  });

  const subscribers: StreamingSubscriberState[] = [];
  const turnId = `bench-turn-${Date.now().toString(36)}`;
  const assistantMessageId = `bench-asst-${Date.now().toString(36)}`;

  try {
    for (let s = 0; s < STREAM_SUBSCRIBERS; s += 1) {
      const ws = openBunWebSocket(daemon.wsUrl, {
        authorization: `Bearer ${daemon.token}`,
      });
      await waitForWsOpen(ws);

      const snapshotP = waitForWsFrame(ws, (f) => f.kind === 'snapshot');
      const subFrame: WsClientFrame = { kind: 'subscribe', sinceSeq: 0, sessionId: sess.id };
      ws.send(JSON.stringify(subFrame));
      await snapshotP;

      const envelopes: EventEnvelope[] = [];
      let resolveDone: (() => void) | null = null;
      let rejectDone: ((err: Error) => void) | null = null;
      const donePromise = new Promise<void>((res, rej) => {
        resolveDone = res;
        rejectDone = rej;
      });
      const doneTimer = setTimeout(() => {
        rejectDone?.(new Error(`Subscriber #${s} timed out waiting for turn.completed`));
      }, 5000);

      ws.addEventListener('message', (ev: MessageEvent) => {
        try {
          const parsed = JSON.parse(String(ev.data)) as WsServerFrame;
          if (parsed.kind !== 'event') return;
          envelopes.push(parsed.envelope);
          if (
            parsed.envelope.event.type === 'turn.completed'
            && parsed.envelope.event.turnId === turnId
          ) {
            clearTimeout(doneTimer);
            resolveDone?.();
          }
        } catch {
          // Ignore non-JSON frames
        }
      });

      subscribers.push({ ws, envelopes, donePromise });
    }

    daemon.sink.commit([
      {
        sessionId: sess.id,
        event: {
          type: 'turn.started',
          sessionId: sess.id,
          turnId,
          userMessageId: `bench-user-${Date.now().toString(36)}`,
          assistantMessageId,
          driverId: 'native',
        },
      },
    ]);

    let expectedText = '';
    const tStart = performance.now();
    for (let i = 0; i < STREAM_TOKENS; i += 1) {
      const chunk = `tok_${i} `;
      expectedText += chunk;
      daemon.engine.emitDelta(sess.id, turnId, assistantMessageId, chunk);
    }
    daemon.sink.flushStreamingDeltas();
    const tPostFlush = performance.now();
    daemon.engine.settleTurnCompleted(sess.id, turnId, assistantMessageId, expectedText);

    await Promise.all(subscribers.map((sub) => sub.donePromise));
    const tDrained = performance.now();

    let duplicateDurableFullBodies = 0;
    let totalDurableAcks = 0;
    let totalLiveDeltas = 0;
    let textExactMatch = true;

    for (const sub of subscribers) {
      const durableFull = sub.envelopes.filter(
        (e) => e.seq > 0 && (e.event.type === 'turn.delta' || e.event.type === 'turn.thinking_delta'),
      );
      const durableAcks = sub.envelopes.filter(
        (e) => e.seq > 0 && e.event.type === 'turn.delta_ack',
      );
      const liveDeltas = sub.envelopes.filter(
        (e) => e.seq === 0 && e.event.type === 'turn.delta',
      );
      duplicateDurableFullBodies += durableFull.length;
      totalDurableAcks += durableAcks.length;
      totalLiveDeltas += liveDeltas.length;

      const reconstructed = reconstructTextDeltas(sub.envelopes);
      if (reconstructed !== expectedText) {
        textExactMatch = false;
      }
    }

    return {
      totalDrainMs: tDrained - tStart,
      postFlushDrainMs: tDrained - tPostFlush,
      duplicateDurableFullBodies,
      totalDurableAcks,
      totalLiveDeltas,
      textExactMatch,
    };
  } finally {
    for (const sub of subscribers) {
      sub.ws.close();
    }
  }
}

async function main(): Promise<void> {
  const repoRoot = resolve('.');
  const tempRoot = mkdtempSync(join(tmpdir(), 'gv-perf-bench-'));
  const prevHome = process.env['HOME'];
  const prevGvHome = process.env['GOODVIBES_HOME'];
  const prevIsolated = process.env['GOODVIBES_TEST_ISOLATED'];

  const isolatedHome = join(tempRoot, 'home');
  const isolatedGvHome = join(isolatedHome, '.goodvibes', 'v4');
  mkdirSync(isolatedGvHome, { recursive: true });

  process.env['HOME'] = isolatedHome;
  process.env['GOODVIBES_HOME'] = isolatedGvHome;
  process.env['GOODVIBES_TEST_ISOLATED'] = '1';

  const isolatedEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) isolatedEnv[k] = v;
  }

  let sharedDaemon: RunningDaemon | null = null;
  const rows: BenchRow[] = [];
  const failures: string[] = [];

  try {
    // 1. CLI --version cold start (median of 5 runs)
    const cli = await runCliVersionBench(repoRoot, isolatedEnv);
    const cliOk = cli.medianMs <= BUDGETS.cliVersionMedianMs;
    rows.push({
      name: `CLI --version cold start (median of ${CLI_RUNS})`,
      measured: `${fmtMs(cli.medianMs)} [${cli.samplesMs.map((s) => s.toFixed(1)).join(', ')}]`,
      budget: `<= ${BUDGETS.cliVersionMedianMs} ms`,
      ok: cliOk,
    });
    if (!cliOk) {
      failures.push(
        `CLI --version cold start median ${fmtMs(cli.medianMs)} exceeds budget ${BUDGETS.cliVersionMedianMs} ms`,
      );
    }

    // 2. Daemon cold start (startDaemon -> /health 200, median of 3 runs)
    const boot = await runDaemonColdStartBench(tempRoot);
    const bootOk = boot.medianMs <= BUDGETS.daemonColdStartMedianMs;
    rows.push({
      name: `Daemon cold start to /health (median of ${DAEMON_BOOT_RUNS})`,
      measured: `${fmtMs(boot.medianMs)} [${boot.samplesMs.map((s) => s.toFixed(1)).join(', ')}]`,
      budget: `<= ${BUDGETS.daemonColdStartMedianMs} ms`,
      ok: bootOk,
    });
    if (!bootOk) {
      failures.push(
        `Daemon cold start median ${fmtMs(boot.medianMs)} exceeds budget ${BUDGETS.daemonColdStartMedianMs} ms`,
      );
    }

    // Start dedicated isolated daemon for WS RPC and streaming fanout benchmarks
    const liveDir = join(tempRoot, 'daemon-live');
    mkdirSync(liveDir, { recursive: true });
    sharedDaemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir: liveDir,
      dbPath: join(liveDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      enforceSingleWriter: false,
    });

    // 3. Hot-path loopback WS RPC p95
    const rpcStats = await runWsRpcBench(sharedDaemon);
    for (const method of WS_RPC_METHODS) {
      const stat = rpcStats.get(method)!;
      const ok = stat.p95Ms <= BUDGETS.wsRpcP95Ms;
      rows.push({
        name: `WS RPC ${method} p95 (${WS_RPC_ITERATIONS_PER_METHOD} calls)`,
        measured: `p50=${fmtMs(stat.p50Ms)} p95=${fmtMs(stat.p95Ms)} max=${fmtMs(stat.maxMs)}`,
        budget: `p95 <= ${BUDGETS.wsRpcP95Ms} ms`,
        ok,
      });
      if (!ok) {
        failures.push(
          `WS RPC ${method} p95 ${fmtMs(stat.p95Ms)} exceeds budget ${BUDGETS.wsRpcP95Ms} ms`,
        );
      }
    }

    // 4. Streaming fanout (500 turn.delta tokens -> 3 live WS subscribers)
    const stream = await runStreamingFanoutBench(sharedDaemon);
    const drainOk =
      stream.totalDrainMs < BUDGETS.streamingDrainMs
      || stream.postFlushDrainMs < BUDGETS.streamingPostFlushMs;
    const dedupOk = stream.duplicateDurableFullBodies === 0 && stream.totalDurableAcks > 0 && stream.textExactMatch;
    rows.push({
      name: `Streaming fanout (${STREAM_TOKENS} tokens x ${STREAM_SUBSCRIBERS} WS)`,
      measured: `total=${fmtMs(stream.totalDrainMs)} postFlush=${fmtMs(stream.postFlushDrainMs)}`,
      budget: `< ${BUDGETS.streamingDrainMs} ms (or postFlush < ${BUDGETS.streamingPostFlushMs} ms)`,
      ok: drainOk,
    });
    rows.push({
      name: 'Streaming wire dedup & integrity',
      measured: `dupBodies=${stream.duplicateDurableFullBodies} acks=${stream.totalDurableAcks} liveFrames=${stream.totalLiveDeltas} exact=${stream.textExactMatch}`,
      budget: 'dupBodies=0 & exact=true',
      ok: dedupOk,
    });
    if (!drainOk) {
      failures.push(
        `Streaming fanout drain total=${fmtMs(stream.totalDrainMs)} (postFlush=${fmtMs(stream.postFlushDrainMs)}) exceeded budget (< ${BUDGETS.streamingDrainMs} ms / postFlush < ${BUDGETS.streamingPostFlushMs} ms)`,
      );
    }
    if (!dedupOk) {
      failures.push(
        `Streaming wire dedup failed: dupBodies=${stream.duplicateDurableFullBodies}, acks=${stream.totalDurableAcks}, exact=${stream.textExactMatch}`,
      );
    }

    // Print summary table
    const c1 = Math.max(24, ...rows.map((r) => r.name.length));
    const c2 = Math.max(16, ...rows.map((r) => r.measured.length));
    const c3 = Math.max(14, ...rows.map((r) => r.budget.length));
    console.log(`${'Benchmark'.padEnd(c1)}  ${'Measured'.padEnd(c2)}  ${'Budget'.padEnd(c3)}  Status`);
    console.log(`${'-'.repeat(c1)}  ${'-'.repeat(c2)}  ${'-'.repeat(c3)}  ------`);
    for (const r of rows) {
      console.log(`${r.name.padEnd(c1)}  ${r.measured.padEnd(c2)}  ${r.budget.padEnd(c3)}  ${r.ok ? 'OK' : 'FAIL'}`);
    }

    if (failures.length > 0) {
      console.error(`\nperf-bench FAILED (${failures.length} budget violation(s)):`);
      for (const f of failures) {
        console.error(`  - ${f}`);
      }
      process.exit(1);
    }

    console.log('\nperf-bench OK (all cold-start, WS RPC, and streaming fanout budgets met).');
  } finally {
    if (sharedDaemon) {
      await sharedDaemon.stop().catch(() => {});
    }
    if (prevHome === undefined) delete process.env['HOME'];
    else process.env['HOME'] = prevHome;
    if (prevGvHome === undefined) delete process.env['GOODVIBES_HOME'];
    else process.env['GOODVIBES_HOME'] = prevGvHome;
    if (prevIsolated === undefined) delete process.env['GOODVIBES_TEST_ISOLATED'];
    else process.env['GOODVIBES_TEST_ISOLATED'] = prevIsolated;
    try {
      rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Windows may keep SQLite WAL handles briefly open after stop
    }
  }
}

await main();
