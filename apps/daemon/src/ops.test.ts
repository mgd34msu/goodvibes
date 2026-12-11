import { createHash } from 'node:crypto';
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GoodVibesClient, applyEnvelope, createInitialClientState } from '@goodvibes/client-runtime';
import { WEBSOCKET_CHUNK_CHARS, type EventEnvelope } from '@goodvibes/contracts';
import { NativeAgentDriver } from '@goodvibes/driver-native';
import { BootRollbackCoordinator, BootRollbackTriggeredError, decideCrashLoopRollback, writePreviousVersionSidecar } from './boot-rollback.ts';
import { compareVersions, DaemonAutoUpdater } from './auto-updater.ts';
import { startDaemon } from './server.ts';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe('Milestone A: Daemon boot-rollback, auto-updater, SSE fallback & chunked WS E2E', () => {
  test('BootRollbackCoordinator enforces all 4 crash-loop rollback safety invariants', async () => {
    const dir = makeTempDir('gv-rollback-');
    try {
      const binPath = join(dir, 'goodvibes');
      const prevPath = `${binPath}.previous`;
      writeFileSync(binPath, 'bad-build-2.0.0', 'utf8');
      writeFileSync(prevPath, 'good-build-1.9.0', 'utf8');

      let now = 1_700_000_000_000;
      const coord = new BootRollbackCoordinator({
        dataDir: dir,
        currentVersion: '2.0.0',
        targets: [{ label: 'goodvibes', path: binPath, previousVersion: '1.9.0' }],
        now: () => { now += 5_000; return now; },
      });

      // Attempts 1, 2, 3 record failures without rolling back yet (prior failures = 0, 1, 2)
      expect(coord.recordBootAttemptAndCheckRollback()).toMatchObject({ rolledBack: false, reason: 'healthy', failedStarts: 0 });
      expect(coord.recordBootAttemptAndCheckRollback()).toMatchObject({ rolledBack: false, reason: 'healthy', failedStarts: 1 });
      expect(coord.recordBootAttemptAndCheckRollback()).toMatchObject({ rolledBack: false, reason: 'healthy', failedStarts: 2 });

      // 4th attempt sees 3 rapid prior failed starts -> restores .previous atomically!
      const fourth = coord.recordBootAttemptAndCheckRollback();
      expect(fourth.rolledBack).toBe(true);
      if (fourth.rolledBack) {
        expect(fourth.rejectedVersion).toBe('2.0.0');
        expect(fourth.restored).toEqual(['goodvibes']);
        expect(fourth.receipt.message).toContain('2.0.0');
      }
      expect(readFileSync(binPath, 'utf8')).toBe('good-build-1.9.0');
      expect(readFileSync(prevPath, 'utf8')).toBe('bad-build-2.0.0');
      expect(coord.getRejectedVersion()).toBe('2.0.0');

      // Invariant 2 (anti-oscillation): never rolls back twice in a row before a healthy boot
      const secondVerdict = decideCrashLoopRollback({
        currentVersion: '1.9.0',
        lastStartedVersion: undefined,
        failedStarts: 5,
        autoRollbackAt: coord.readMarker().autoRollbackAt,
        hasKeptPrevious: true,
      });
      expect(secondVerdict).toEqual({ rollback: false, reason: 'already-rolled-back' });

      // Invariant 3 (healthy-build immunity): after a build reaches healthy startup, environmental failures never trigger rollback
      const restoredCoord = new BootRollbackCoordinator({
        dataDir: dir,
        currentVersion: '1.9.0',
        targets: [{ label: 'goodvibes', path: binPath, previousVersion: '2.0.0' }],
        now: () => { now += 5_000; return now; },
      });
      restoredCoord.markBootHealthy();
      restoredCoord.recordBootAttemptAndCheckRollback();
      restoredCoord.recordBootAttemptAndCheckRollback();
      restoredCoord.recordBootAttemptAndCheckRollback();
      const envFailure = restoredCoord.recordBootAttemptAndCheckRollback();
      expect(envFailure).toMatchObject({ rolledBack: false, reason: 'previously-healthy-build' });
      expect(readFileSync(binPath, 'utf8')).toBe('good-build-1.9.0');

      // Invariant 4 (no kept previous / rejected previous)
      expect(
        decideCrashLoopRollback({
          currentVersion: '3.0.0',
          lastStartedVersion: undefined,
          failedStarts: 3,
          autoRollbackAt: undefined,
          hasKeptPrevious: false,
        }),
      ).toEqual({ rollback: false, reason: 'no-kept-previous' });

      expect(
        decideCrashLoopRollback({
          currentVersion: '2.1.0',
          lastStartedVersion: undefined,
          failedStarts: 3,
          autoRollbackAt: undefined,
          hasKeptPrevious: true,
          previousVersion: '2.0.0',
          rejectedVersion: '2.0.0',
        }),
      ).toEqual({ rollback: false, reason: 'previous-is-rejected' });

      // P0-6: never roll back onto a kept copy that is not strictly older than currentVersion
      expect(
        decideCrashLoopRollback({
          currentVersion: '2.0.0',
          lastStartedVersion: undefined,
          failedStarts: 3,
          autoRollbackAt: undefined,
          hasKeptPrevious: true,
          previousVersion: '2.1.0',
        }),
      ).toEqual({ rollback: false, reason: 'previous-not-older' });

      // P0-2: startDaemon() detects crash-loop rollback on boot 4, throws BootRollbackTriggeredError,
      // swaps binary, releases homeLock, and preserves rejectedVersion (never calls markBootHealthy)
      const bootDir = makeTempDir('gv-boot-daemon-');
      try {
        const daemonBin = join(bootDir, 'goodvibes-daemon');
        writeFileSync(daemonBin, 'broken-4.0.0-alpha.1', 'utf8');
        writeFileSync(`${daemonBin}.previous`, 'good-3.9.0', 'utf8');
        writePreviousVersionSidecar(daemonBin, '3.9.0');
        const preCoord = new BootRollbackCoordinator({
          dataDir: bootDir,
          currentVersion: '4.0.0-alpha.1',
          targets: [{ label: 'goodvibes-daemon', path: daemonBin }],
        });
        preCoord.recordBootAttemptAndCheckRollback();
        preCoord.recordBootAttemptAndCheckRollback();
        preCoord.recordBootAttemptAndCheckRollback();

        let bootErr: unknown;
        try {
          await startDaemon({
            host: '127.0.0.1',
            port: 0,
            dataDir: bootDir,
            token: 't',
            writeDiscoveryFile: false,
            rollbackTargets: [{ label: 'goodvibes-daemon', path: daemonBin }],
          });
        } catch (err) {
          bootErr = err;
        }
        expect(bootErr).toBeInstanceOf(BootRollbackTriggeredError);
        expect(readFileSync(daemonBin, 'utf8')).toBe('good-3.9.0');
        expect(readFileSync(`${daemonBin}.previous`, 'utf8')).toBe('broken-4.0.0-alpha.1');
        expect(existsSync(join(bootDir, 'owner.json'))).toBe(false);
        expect(preCoord.getRejectedVersion()).toBe('4.0.0-alpha.1');
      } finally {
        rmSync(bootDir, { recursive: true, force: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('DaemonAutoUpdater handles semver, rejected hold, busy deferral, SHA-256 verification, quiet-window alerts & atomic swap', async () => {
    expect(compareVersions('4.0.0-alpha.2', '4.0.0-alpha.1')).toBe(1);
    expect(compareVersions('4.0.0', '4.0.0-alpha.9')).toBe(1);
    expect(compareVersions('4.0.0', 'v4.0.0')).toBe(0);

    const dir = makeTempDir('gv-updater-');
    try {
      const binPath = join(dir, 'goodvibes');
      writeFileSync(binPath, 'v4.0.0-binary', 'utf8');

      const newBytes = new TextEncoder().encode('v4.1.0-verified-binary');
      const goodSha = createHash('sha256').update(newBytes).digest('hex');

      let now = 1_700_000_000_000;
      let feedMode: 'up-to-date' | 'rejected' | 'new' | 'bad-sha' | 'http-500' = 'up-to-date';
      let downloadHits = 0;
      let idle = true;
      let flipBusyOnDownload = false;
      const receipts: string[] = [];
      let stopGracefullyCalls = 0;
      let restartOk = true;
      let incompleteHandoverReason = '';

      const fetchImpl = (async (input: string | URL | Request): Promise<Response> => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('/latest')) {
          if (feedMode === 'http-500') return new Response('down', { status: 500 });
          const version = feedMode === 'up-to-date'
            ? '4.0.0'
            : feedMode === 'rejected'
              ? '4.0.1'
              : '4.1.0';
          return Response.json({
            version,
            assetUrl: 'http://127.0.0.1:9999/download/goodvibes',
            sha256: feedMode === 'bad-sha' ? '0'.repeat(64) : goodSha,
          });
        }
        downloadHits += 1;
        if (flipBusyOnDownload) idle = false;
        return new Response(newBytes, { status: 200 });
      }) as typeof fetch;

      const updater = new DaemonAutoUpdater({
        enabled: true,
        currentVersion: '4.0.0',
        binaryPath: binPath,
        releasesLatestUrl: 'http://127.0.0.1:9999/latest',
        failureQuietWindowMs: 60_000,
        isIdle: () => idle,
        describeActiveWork: () => ['session:active_1'],
        getRejectedVersion: () => '4.0.1',
        fetchImpl,
        now: () => now,
        stopGracefully: () => { stopGracefullyCalls += 1; },
        requestRestart: () => (restartOk ? { ok: true } : { ok: false, reason: 'systemd unavailable' }),
        onIncompleteHandover: (r) => { incompleteHandoverReason = r; },
        onReceipt: (r) => { receipts.push(`${r.kind}:${r.message}`); },
      });

      // 1. Up-to-date
      expect(await updater.checkNow()).toEqual({ status: 'up-to-date', latestVersion: '4.0.0' });

      // 2. Rejected version is held without downloading
      feedMode = 'rejected';
      expect(await updater.checkNow()).toEqual({ status: 'held-rejected', version: '4.0.1' });
      expect(downloadHits).toBe(0);

      // 3. Busy BEFORE download -> defers without downloading
      feedMode = 'new';
      idle = false;
      expect(await updater.checkNow()).toEqual({
        status: 'deferred-busy',
        version: '4.1.0',
        activeWork: ['session:active_1'],
      });
      expect(downloadHits).toBe(0);

      // 4. Busy DURING download -> discards staged bytes and keeps live binary untouched
      idle = true;
      flipBusyOnDownload = true;
      expect(await updater.checkNow()).toEqual({
        status: 'deferred-busy',
        version: '4.1.0',
        activeWork: ['session:active_1'],
      });
      expect(downloadHits).toBe(1);
      expect(readFileSync(binPath, 'utf8')).toBe('v4.0.0-binary');
      flipBusyOnDownload = false;
      idle = true;

      // 5. SHA-256 mismatch rejects update, leaves live binary untouched, and P0-4: does NOT emit false recovery on repeat
      feedMode = 'bad-sha';
      const badShaRes1 = await updater.checkNow();
      expect(badShaRes1.status).toBe('error');
      if (badShaRes1.status === 'error') {
        expect(badShaRes1.error).toContain('SHA-256');
        expect(badShaRes1.alerted).toBe(true);
      }
      now += 5_000;
      const badShaRes2 = await updater.checkNow();
      expect(badShaRes2).toMatchObject({ status: 'error', alerted: false });
      expect(receipts.some((r) => r.startsWith('update-recovered:'))).toBe(false);
      expect(readFileSync(binPath, 'utf8')).toBe('v4.0.0-binary');

      // 6. Quiet-window deduplication + recovery receipt on genuine healthy check
      feedMode = 'http-500';
      const err1 = await updater.checkNow();
      expect(err1).toMatchObject({ status: 'error', alerted: true });
      now += 10_000;
      const err2 = await updater.checkNow();
      expect(err2).toMatchObject({ status: 'error', alerted: false });
      feedMode = 'up-to-date';
      await updater.checkNow();
      expect(receipts.some((r) => r.startsWith('update-recovered:'))).toBe(true);

      // 7. Verified update with incomplete handover pauses updater so it never re-installs; zero leaked .staged files
      feedMode = 'new';
      restartOk = false;
      const swapRes = await updater.checkNow();
      expect(swapRes.status).toBe('handover-incomplete');
      expect(incompleteHandoverReason).toBe('systemd unavailable');
      expect(stopGracefullyCalls).toBe(1);
      expect(readFileSync(binPath, 'utf8')).toBe('v4.1.0-verified-binary');
      expect(readFileSync(`${binPath}.previous`, 'utf8')).toBe('v4.0.0-binary');
      expect(readFileSync(`${binPath}.previous.version`, 'utf8').trim()).toBe('4.0.0');
      expect(updater.getStatus().paused).toBe(true);
      expect(await updater.checkNow()).toEqual({ status: 'paused' });
      expect(readdirSync(dir).filter((f) => f.includes('.staged'))).toEqual([]);

      // P0-3: SSRF DNS resolution check, redirect blocking, GitHub SHA256SUMS + signed query params, and byte caps
      const ssrfUpdater = new DaemonAutoUpdater({
        enabled: true,
        currentVersion: '4.0.0',
        binaryPath: binPath,
        releasesLatestUrl: 'https://releases.example.com/latest',
        dnsLookupFn: async () => [{ address: '169.254.169.254' }],
        isIdle: () => true,
        fetchImpl: async () => new Response('{}', { status: 200 }),
      });
      const ssrfRes = await ssrfUpdater.checkNow();
      expect(ssrfRes.status).toBe('error');
      if (ssrfRes.status === 'error') expect(ssrfRes.error).toContain('cloud metadata');

      const redirectUpdater = new DaemonAutoUpdater({
        enabled: true,
        currentVersion: '4.0.0',
        binaryPath: binPath,
        releasesLatestUrl: 'http://127.0.0.1:9999/latest',
        isIdle: () => true,
        fetchImpl: async () => new Response(null, { status: 302, headers: { Location: 'http://169.254.169.254/latest/meta-data/' } }),
      });
      const redirRes = await redirectUpdater.checkNow();
      expect(redirRes.status).toBe('error');
      if (redirRes.status === 'error') expect(redirRes.error).toContain('cloud metadata');

      const ghBinPath = join(dir, 'gh-goodvibes');
      writeFileSync(ghBinPath, 'v4.0.0-gh', 'utf8');
      const ghBytes = new TextEncoder().encode('v4.2.0-gh-binary');
      const ghSha = createHash('sha256').update(ghBytes).digest('hex');
      const ghUpdater = new DaemonAutoUpdater({
        enabled: true,
        currentVersion: '4.0.0',
        binaryPath: ghBinPath,
        assetName: 'goodvibes-linux-x64',
        releasesLatestUrl: 'http://127.0.0.1:9999/releases/latest',
        isIdle: () => true,
        fetchImpl: (async (input: string | URL | Request): Promise<Response> => {
          const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          if (u.includes('/releases/latest')) {
            return Response.json({
              tag_name: 'v4.2.0',
              assets: [
                { name: 'goodvibes-linux-x64', browser_download_url: 'http://127.0.0.1:9999/cdn/goodvibes-linux-x64?sig=signed123' },
                { name: 'SHA256SUMS', browser_download_url: 'http://127.0.0.1:9999/cdn/SHA256SUMS?sig=sums456' },
              ],
            });
          }
          if (u.includes('SHA256SUMS')) {
            return new Response(`${ghSha}  goodvibes-linux-x64\n`, { status: 200 });
          }
          return new Response(ghBytes, { status: 200 });
        }) as typeof fetch,
        requestRestart: () => ({ ok: true }),
      });
      expect(await ghUpdater.checkNow()).toMatchObject({ status: 'updated', fromVersion: '4.0.0', toVersion: '4.2.0' });
      expect(readFileSync(ghBinPath, 'utf8')).toBe('v4.2.0-gh-binary');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Live daemon serves SSE fallback (/api/events), Last-Event-ID replay, chunked WS, and ops RPCs', async () => {
    const dir = makeTempDir('gv-daemon-ops-');
    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir: dir,
      token: 'ops-test-token',
      writeDiscoveryFile: false,
    });
    try {
      // Single-writer lock file exists while daemon runs
      expect(existsSync(join(dir, 'owner.json'))).toBe(true);

      // SSE rejects missing auth (401), disallowed origin (403), invalid domain (400)
      const unauthRes = await fetch(`${daemon.url}/api/events`);
      expect(unauthRes.status).toBe(401);

      const badOriginRes = await fetch(`${daemon.url}/api/events`, {
        headers: { Authorization: `Bearer ${daemon.token}`, Origin: 'https://evil.example' },
      });
      expect(badOriginRes.status).toBe(403);

      const badDomainRes = await fetch(`${daemon.url}/api/events?domains=nonexistent`, {
        headers: { Authorization: `Bearer ${daemon.token}` },
      });
      expect(badDomainRes.status).toBe(400);

      // Connect GoodVibesClient in pure SSE transport mode
      const sseEvents: EventEnvelope[] = [];
      const sseClient = new GoodVibesClient({
        wsUrl: daemon.wsUrl,
        httpBaseUrl: daemon.url,
        token: daemon.token,
        transport: 'sse',
        reconnect: false,
      });

      let resolveToolSeen!: () => void;
      const toolSeen = new Promise<void>((r) => { resolveToolSeen = r; });
      sseClient.subscribeEvents((env) => {
        sseEvents.push(env);
        if (env.event.type === 'turn.tool_call') resolveToolSeen();
      });

      await sseClient.connect();
      expect(sseClient.getActiveTransport()).toBe('sse');

      // Invoke Milestone A ops RPCs over HTTP fallback via SSE client
      const bootStatus = await sseClient.call<{ lastStartedVersion?: string }>('daemon.boot.status');
      expect(bootStatus.lastStartedVersion).toBe('4.0.0-alpha.1');

      const updateStatus = await sseClient.call<{ currentVersion: string; enabled: boolean }>('daemon.update.status');
      expect(updateStatus.currentVersion).toBe('4.0.0-alpha.1');

      const dlq = await sseClient.call<{ rows: unknown[] }>('daemon.outbox.deadLetters');
      expect(dlq.rows).toEqual([]);

      const metrics = await sseClient.call<{ sseClients: number; outboxWorker: { maxConcurrentEffects: number } }>('daemon.transport.metrics');
      expect(metrics.sseClients).toBeGreaterThanOrEqual(1);
      expect(metrics.outboxWorker.maxConcurrentEffects).toBe(8);

      // Emit a tool event and confirm SSE delivers it live
      const proj = daemon.engine.upsertProject({ name: 'sse-proj', path: dir });
      const sess = daemon.engine.createSession({ projectId: proj.id, title: 'SSE Session' });
      const seqBeforeTool = daemon.sink.getCurrentSeq();
      daemon.engine.emitToolCall(sess.id, 't_sse', {
        callId: 'c_sse',
        toolName: 'exec',
        label: 'Run check',
        status: 'running',
        startedAt: Date.now(),
      });
      await toolSeen;
      expect(sseEvents.some((e) => e.event.type === 'turn.tool_call')).toBe(true);
      sseClient.disconnect();

      // Verify Last-Event-ID replay + session-scoped RENDER_GRADE_SESSION_DOMAINS default (includes `tools`, filters `fleet`)
      daemon.engine.upsertFleetNode({
        id: 'fleet_only_node',
        kind: 'background-service',
        label: 'Background heartbeat',
        status: 'idle',
        isBackgroundService: true,
        updatedAt: Date.now(),
      });
      const replayAbort = new AbortController();
      const replayRes = await fetch(`${daemon.url}/api/events?sessionId=${encodeURIComponent(sess.id)}`, {
        headers: {
          Authorization: `Bearer ${daemon.token}`,
          'Last-Event-ID': String(seqBeforeTool),
        },
        signal: replayAbort.signal,
      });
      expect(replayRes.status).toBe(200);
      const reader = replayRes.body!.getReader();
      const firstChunk = new TextDecoder().decode((await reader.read()).value);
      replayAbort.abort();
      try { await reader.cancel(); } catch { /* ignore */ }
      expect(firstChunk).toContain('turn.tool_call');
      expect(firstChunk).not.toContain('fleet.upserted');
      expect(firstChunk).not.toContain('event: snapshot');

      // P1-11: caught-up Last-Event-ID immediately flushes `: connected\n\n` instead of stalling headers
      const caughtUpAbort = new AbortController();
      const caughtUpRes = await fetch(`${daemon.url}/api/events`, {
        headers: {
          Authorization: `Bearer ${daemon.token}`,
          'Last-Event-ID': String(daemon.sink.getCurrentSeq()),
        },
        signal: caughtUpAbort.signal,
      });
      const caughtUpReader = caughtUpRes.body!.getReader();
      const caughtUpChunk = new TextDecoder().decode((await caughtUpReader.read()).value);
      caughtUpAbort.abort();
      try { await caughtUpReader.cancel(); } catch { /* ignore */ }
      expect(caughtUpChunk).toContain(': connected');

      // P1-9: out-of-order ephemeral seq=0 chunk with offset > existing.length is ignored so durable catch-up doesn't corrupt text
      let gapSt = createInitialClientState();
      gapSt = applyEnvelope(gapSt, {
        seq: 1,
        eventId: 'g1',
        ts: 1,
        sessionId: 'sg',
        event: { type: 'turn.started', sessionId: 'sg', turnId: 'tg', userMessageId: 'ug', assistantMessageId: 'ag', driverId: 'native' },
      });
      gapSt = applyEnvelope(gapSt, {
        seq: 0,
        eventId: 'g_ooo',
        ts: 2,
        sessionId: 'sg',
        event: { type: 'turn.delta', sessionId: 'sg', turnId: 'tg', assistantMessageId: 'ag', delta: 'WORLD', offset: 6 },
      });
      expect(gapSt.messagesBySession['sg']?.[0]?.content).toBe('');
      gapSt = applyEnvelope(gapSt, {
        seq: 2,
        eventId: 'g_dur',
        ts: 3,
        sessionId: 'sg',
        event: { type: 'turn.delta', sessionId: 'sg', turnId: 'tg', assistantMessageId: 'ag', delta: 'HELLO WORLD', offset: 0 },
      });
      expect(gapSt.messagesBySession['sg']?.[0]?.content).toBe('HELLO WORLD');

      // Verify GoodVibesClient({ transport: 'auto' }) automatically falls back to SSE when WS upgrade fails
      const autoClient = new GoodVibesClient({
        wsUrl: `${daemon.url.replace(/^http/, 'ws')}/ws-unavailable`,
        httpBaseUrl: daemon.url,
        token: daemon.token,
        transport: 'auto',
        reconnect: false,
      });
      await autoClient.connect();
      expect(autoClient.getActiveTransport()).toBe('sse');
      const autoMetrics = await autoClient.call<{ sseClients: number }>('daemon.transport.metrics');
      expect(autoMetrics.sseClients).toBeGreaterThanOrEqual(1);
      autoClient.disconnect();

      // Verify idempotent offset delta merge in client-runtime (live seq=0 + flushed durable seq=N -> zero duplication)
      let st = createInitialClientState();
      st = applyEnvelope(st, {
        seq: 1,
        eventId: 'e1',
        ts: 1,
        sessionId: 's1',
        event: { type: 'turn.started', sessionId: 's1', turnId: 't1', userMessageId: 'u1', assistantMessageId: 'a1', driverId: 'native' },
      });
      st = applyEnvelope(st, {
        seq: 0,
        eventId: 'live1',
        ts: 2,
        sessionId: 's1',
        event: { type: 'turn.delta', sessionId: 's1', turnId: 't1', assistantMessageId: 'a1', delta: 'Hel', offset: 0 },
      });
      st = applyEnvelope(st, {
        seq: 0,
        eventId: 'live2',
        ts: 3,
        sessionId: 's1',
        event: { type: 'turn.delta', sessionId: 's1', turnId: 't1', assistantMessageId: 'a1', delta: 'lo ', offset: 3 },
      });
      // Durable flushed batch arrives covering offset 0..6 ("Hello ") -> zero duplication, cursor advances to 2
      st = applyEnvelope(st, {
        seq: 2,
        eventId: 'dur1',
        ts: 4,
        sessionId: 's1',
        event: { type: 'turn.delta', sessionId: 's1', turnId: 't1', assistantMessageId: 'a1', delta: 'Hello ', offset: 0 },
      });
      expect(st.cursor).toBe(2);
      expect(st.messagesBySession['s1']?.[0]?.content).toBe('Hello ');

      // Reconnecting client that only saw "Hel" at seq=1 receives durable "Hello " (offset 0) -> completes to "Hello " without duplication
      let reconnectSt = createInitialClientState();
      reconnectSt = applyEnvelope(reconnectSt, {
        seq: 1,
        eventId: 'e1',
        ts: 1,
        sessionId: 's1',
        event: { type: 'turn.started', sessionId: 's1', turnId: 't1', userMessageId: 'u1', assistantMessageId: 'a1', driverId: 'native' },
      });
      reconnectSt = applyEnvelope(reconnectSt, {
        seq: 0,
        eventId: 'live1',
        ts: 2,
        sessionId: 's1',
        event: { type: 'turn.delta', sessionId: 's1', turnId: 't1', assistantMessageId: 'a1', delta: 'Hel', offset: 0 },
      });
      reconnectSt = applyEnvelope(reconnectSt, {
        seq: 2,
        eventId: 'dur1',
        ts: 4,
        sessionId: 's1',
        event: { type: 'turn.delta', sessionId: 's1', turnId: 't1', assistantMessageId: 'a1', delta: 'Hello ', offset: 0 },
      });
      expect(reconnectSt.messagesBySession['s1']?.[0]?.content).toBe('Hello ');

      // Live >64KB chunked WS delivery end-to-end through real daemon WebSocketOutbox -> GoodVibesClient assembler
      const wsClient = new GoodVibesClient({ wsUrl: daemon.wsUrl, token: daemon.token, reconnect: false });
      await wsClient.connect();
      // Round-trip one RPC so the server has processed our `subscribe` frame before emitting the test event
      await wsClient.call('daemon.transport.metrics');
      let resolveBigEvent!: (content: string) => void;
      const bigEvent = new Promise<string>((r) => { resolveBigEvent = r; });
      wsClient.subscribeEvents((env) => {
        if (env.event.type === 'message.upserted' && env.event.message.content.length > WEBSOCKET_CHUNK_CHARS) {
          resolveBigEvent(env.event.message.content);
        }
      });
      const hugePayload = 'M'.repeat(WEBSOCKET_CHUNK_CHARS + 4096);
      daemon.sink.commit([
        {
          event: {
            type: 'message.upserted',
            message: {
              id: 'msg_huge_1',
              sessionId: sess.id,
              role: 'assistant',
              content: hugePayload,
              deliveryState: 'sent',
              createdAt: Date.now(),
              updatedAt: Date.now(),
            },
          },
          sessionId: sess.id,
        },
      ]);
      const receivedHuge = await bigEvent;
      expect(receivedHuge.length).toBe(hugePayload.length);

      // Milestone B P0 #4 regression: compaction.restore preserves assistant toolCalls as tools_json, never forges user rows from tool messages, emits session.updated, and rejects non-idle restore
      const native = daemon.drivers.get('native');
      expect(native instanceof NativeAgentDriver).toBe(true);
      if (native instanceof NativeAgentDriver) {
        const snap = native.compactionSnapshots.save({
          sessionId: sess.id,
          timestamp: Date.now(),
          trigger: 'manual',
          strategy: 'autocompact',
          messagesBefore: 5,
          messagesAfter: 2,
          tokensBeforeEstimate: 500,
          tokensAfterEstimate: 100,
          before: [
            { role: 'system', content: 'sys prompt' },
            { role: 'user', content: 'check file a.ts' },
            { role: 'assistant', content: 'Reading a.ts', toolCalls: [{ id: 'tc_r1', name: 'read', arguments: '{"path":"a.ts"}' }] },
            { role: 'tool', toolCallId: 'tc_r1', toolName: 'read', content: 'file body here' },
            { role: 'assistant', content: 'Done reading a.ts' },
          ],
        });
        let sawSessionUpdated = false;
        wsClient.subscribeEvents((env) => {
          if (env.event.type === 'session.updated' && env.event.session.id === sess.id) {
            sawSessionUpdated = true;
          }
        });
        const restoreRes = await wsClient.call<{ ok: boolean; restoredMessages: number }>('compaction.restore', {
          sessionId: sess.id,
          snapshotRef: snap.snapshotId,
        });
        expect(restoreRes.ok).toBe(true);
        // 5 input messages minus 1 system minus 1 tool = 3 restored transcript messages (tool folded into assistant tools_json)
        expect(restoreRes.restoredMessages).toBe(3);
        const restoredMsgs = daemon.sink.listMessages(sess.id);
        expect(restoredMsgs.map((m) => m.role)).toEqual(['user', 'assistant', 'assistant']);
        expect(restoredMsgs[1]?.tools?.[0]).toMatchObject({ callId: 'tc_r1', toolName: 'read', detail: 'file body here' });
        expect(sawSessionUpdated).toBe(true);

        // Non-idle session must refuse compaction.restore
        daemon.sink.db.query("UPDATE sessions SET status = 'running' WHERE id = ?").run(sess.id);
        await expect(
          wsClient.call('compaction.restore', { sessionId: sess.id, snapshotRef: snap.snapshotId }),
        ).rejects.toThrow(/running/);
        daemon.sink.db.query("UPDATE sessions SET status = 'idle' WHERE id = ?").run(sess.id);
      }

      wsClient.disconnect();
    } finally {
      await daemon.stop();
      expect(existsSync(join(dir, 'owner.json'))).toBe(false);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
