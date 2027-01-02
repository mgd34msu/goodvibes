import { createHash } from 'node:crypto';
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GoodVibesClient, applyEnvelope, createInitialClientState, whenLoaded } from '@goodvibes/client-runtime';
import { WEBSOCKET_CHUNK_CHARS, type EventEnvelope } from '@goodvibes/contracts';
import { GOODVIBES_VERSION } from '@goodvibes/contracts/version';
import { describeSummary, type CompactableMessage } from '@goodvibes/driver-native';
import { BootRollbackCoordinator, BootRollbackTriggeredError, decideCrashLoopRollback, writePreviousVersionSidecar } from './boot-rollback.ts';
import { addSummary } from './conversation-summary.ts';
import { packPiece } from './compacted-messages.ts';
import { compareVersions, DaemonAutoUpdater } from './auto-updater.ts';
import { startDaemon } from './server.ts';

/** What a stream gives up to `last`, or its first piece. */
async function streamedUpTo(res: Response, last = ''): Promise<string> {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let text = '';
  do {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  } while (!text.includes(last));
  await reader.cancel().catch(() => {});
  return text;
}

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe('Daemon boot-rollback, auto-updater, SSE fallback & chunked WS E2E', () => {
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
        writeFileSync(daemonBin, 'broken', 'utf8');
        writeFileSync(`${daemonBin}.previous`, 'good-4.0.0', 'utf8');
        writePreviousVersionSidecar(daemonBin, '4.0.0');
        const preCoord = new BootRollbackCoordinator({
          dataDir: bootDir,
          currentVersion: GOODVIBES_VERSION,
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
            token: 'ops-rollback-test-token',
            writeDiscoveryFile: false,
            rollbackTargets: [{ label: 'goodvibes-daemon', path: daemonBin }],
          });
        } catch (err) {
          bootErr = err;
        }
        expect(bootErr).toBeInstanceOf(BootRollbackTriggeredError);
        expect(readFileSync(daemonBin, 'utf8')).toBe('good-4.0.0');
        expect(readFileSync(`${daemonBin}.previous`, 'utf8')).toBe('broken');
        expect(existsSync(join(bootDir, 'owner.json'))).toBe(false);
        expect(preCoord.getRejectedVersion()).toBe(GOODVIBES_VERSION);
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

      const newProgram = '#!/bin/sh\necho goodvibes 4.1.0\n';
      const newBytes = new TextEncoder().encode(newProgram);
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
      let incompleteHandoverStopStarted: boolean | undefined;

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
            assetUrl: 'https://releases.example.com/download/goodvibes',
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
        releasesLatestUrl: 'https://releases.example.com/latest',
        failureQuietWindowMs: 60_000,
        isIdle: () => idle,
        describeActiveWork: () => ['session:active_1'],
        getRejectedVersion: () => '4.0.1',
        fetchImpl,
        now: () => now,
        stopGracefully: () => { stopGracefullyCalls += 1; },
        requestRestart: () => (restartOk ? { ok: true } : { ok: false, reason: 'systemd unavailable' }),
        onIncompleteHandover: (r, stopStarted) => {
          incompleteHandoverReason = r;
          incompleteHandoverStopStarted = stopStarted;
        },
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
      expect(incompleteHandoverStopStarted).toBe(true);
      expect(stopGracefullyCalls).toBe(1);
      expect(readFileSync(binPath, 'utf8')).toBe(newProgram);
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
      if (ssrfRes.status === 'error') expect(ssrfRes.error).toContain('never connects there');

      // Plaintext HTTP and loopback/RFC1918 feeds are strictly refused
      const httpUpdater = new DaemonAutoUpdater({
        enabled: true,
        currentVersion: '4.0.0',
        binaryPath: binPath,
        releasesLatestUrl: 'http://releases.example.com/latest',
        isIdle: () => true,
        fetchImpl: async () => new Response('{}', { status: 200 }),
      });
      const httpRes = await httpUpdater.checkNow();
      expect(httpRes.status).toBe('error');
      if (httpRes.status === 'error') expect(httpRes.error).toContain('has to begin with https://');

      const redirectUpdater = new DaemonAutoUpdater({
        enabled: true,
        currentVersion: '4.0.0',
        binaryPath: binPath,
        releasesLatestUrl: 'https://releases.example.com/latest',
        isIdle: () => true,
        fetchImpl: async () => new Response(null, { status: 302, headers: { Location: 'http://169.254.169.254/latest/meta-data/' } }),
      });
      const redirRes = await redirectUpdater.checkNow();
      expect(redirRes.status).toBe('error');
      if (redirRes.status === 'error') expect(redirRes.error).toMatch(/never connects/);

      const ghBinPath = join(dir, 'gh-goodvibes');
      writeFileSync(ghBinPath, 'v4.0.0-gh', 'utf8');
      const ghBytes = new TextEncoder().encode('#!/bin/sh\necho goodvibes-daemon 4.4.0\n');
      const ghSha = createHash('sha256').update(ghBytes).digest('hex');
      const ghUpdater = new DaemonAutoUpdater({
        enabled: true,
        currentVersion: '4.0.0',
        binaryPath: ghBinPath,
        assetName: 'goodvibes-linux-x64',
        releasesLatestUrl: 'https://releases.example.com/releases/latest',
        isIdle: () => true,
        fetchImpl: (async (input: string | URL | Request): Promise<Response> => {
          const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          if (u.includes('/releases/latest')) {
            return Response.json({
              tag_name: 'v4.4.0',
              assets: [
                { name: 'goodvibes-linux-x64', browser_download_url: 'https://cdn.releases.example.com/goodvibes-linux-x64?sig=signed123' },
                { name: 'SHA256SUMS', browser_download_url: 'https://cdn.releases.example.com/SHA256SUMS?sig=sums456' },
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
      expect(await ghUpdater.checkNow()).toMatchObject({ status: 'updated', fromVersion: '4.0.0', toVersion: '4.4.0' });
      expect(readFileSync(ghBinPath, 'utf8')).toBe('#!/bin/sh\necho goodvibes-daemon 4.4.0\n');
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

      // Invoke Core ops RPCs over HTTP fallback via SSE client.
      // Boot healthy commit is deferred across the post-boot stability window, so immediately after
      // startup `lastStartedVersion` is unset. The start that is underway is not told as one that failed.
      const bootStatusPending = await sseClient.call<{
        version: string;
        lastStartedVersion?: string;
        failedStartTimestamps: readonly number[];
      }>('daemon.boot.status');
      expect(bootStatusPending.version).toBe('4.7.2');
      expect(bootStatusPending.lastStartedVersion).toBeUndefined();
      expect(bootStatusPending.failedStartTimestamps).toEqual([]);

      daemon.bootRollback.markBootHealthy();
      const bootStatus = await sseClient.call<{
        lastStartedVersion?: string;
        failedStartTimestamps: readonly number[];
      }>('daemon.boot.status');
      expect(bootStatus.lastStartedVersion).toBe('4.7.2');
      expect(bootStatus.failedStartTimestamps).toEqual([]);

      const updateStatus = await sseClient.call<{ currentVersion: string; enabled: boolean }>('daemon.update.status');
      expect(updateStatus.currentVersion).toBe('4.7.2');

      const dlq = await sseClient.call<{ rows: unknown[] }>('daemon.outbox.deadLetters');
      expect(dlq.rows).toEqual([]);

      const metrics = await sseClient.call<{ sseClients: number; outboxWorker: { maxConcurrentEffects: number } }>('daemon.transport.metrics');
      expect(metrics.sseClients).toBeGreaterThanOrEqual(1);
      expect(metrics.outboxWorker.maxConcurrentEffects).toBe(8);

      // Emit a tool event and confirm SSE delivers it live. What happens before the state has come is part of the state.
      await whenLoaded(sseClient);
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

      // Verify Last-Event-ID replay matches `/ws` (all domains by default) AND explicit `domains=` filters cleanly
      daemon.sink.commit([{
        event: {
          type: 'fleet.upserted',
          node: {
            id: 'fleet_only_node',
            kind: 'background-service',
            label: 'Background heartbeat',
            status: 'idle',
            isBackgroundService: true,
            updatedAt: Date.now(),
          },
        },
      }]);
      daemon.engine.emitToolCall(sess.id, 't_sse', { callId: 'c_sse_last', toolName: 'exec', label: 'Run check', status: 'done', startedAt: Date.now() });
      const replayAllAbort = new AbortController();
      const replayAllRes = await fetch(`${daemon.url}/api/events?sessionId=${encodeURIComponent(sess.id)}`, {
        headers: {
          Authorization: `Bearer ${daemon.token}`,
          'Last-Event-ID': String(seqBeforeTool),
        },
        signal: replayAllAbort.signal,
      });
      expect(replayAllRes.status).toBe(200);
      const allChunk = await streamedUpTo(replayAllRes, 'c_sse_last');
      replayAllAbort.abort();
      expect(allChunk).toContain('turn.tool_call');
      expect(allChunk).toContain('fleet.upserted');
      expect(allChunk).not.toContain('event: snapshot');

      const replayAbort = new AbortController();
      const replayRes = await fetch(`${daemon.url}/api/events?sessionId=${encodeURIComponent(sess.id)}&domains=tools,turn`, {
        headers: {
          Authorization: `Bearer ${daemon.token}`,
          'Last-Event-ID': String(seqBeforeTool),
        },
        signal: replayAbort.signal,
      });
      expect(replayRes.status).toBe(200);
      const firstChunk = await streamedUpTo(replayRes, 'c_sse_last');
      replayAbort.abort();
      expect(firstChunk).toContain('turn.tool_call');
      expect(firstChunk).not.toContain('fleet.upserted');
      expect(firstChunk).not.toContain('event: snapshot');

      // P1-11: with nothing to catch up on, something comes at once all the same instead of stalling headers
      const caughtUpAbort = new AbortController();
      const caughtUpRes = await fetch(`${daemon.url}/api/events`, {
        headers: {
          Authorization: `Bearer ${daemon.token}`,
          'Last-Event-ID': String(daemon.sink.getCurrentSeq()),
        },
        signal: caughtUpAbort.signal,
      });
      const caughtUpChunk = await streamedUpTo(caughtUpRes);
      caughtUpAbort.abort();
      expect(caughtUpChunk).not.toBe('');
      expect(caughtUpChunk).not.toContain('event: snapshot');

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

      // Regression and security verification tests
      {
        // As version 4.3.0 kept it: only what the model had.
        const before: CompactableMessage[] = [
          { role: 'system', content: 'sys prompt' },
          { role: 'user', content: 'check file a.ts' },
          { role: 'assistant', content: 'Reading a.ts', toolCalls: [{ id: 'tc_r1', name: 'read', arguments: '{"path":"a.ts"}' }] },
          { role: 'tool', toolCallId: 'tc_r1', toolName: 'read', content: 'file body here' },
          { role: 'assistant', content: 'Done reading a.ts' },
        ];
        const snap = describeSummary({
          sessionId: sess.id,
          timestamp: Date.now() - 60_000,
          trigger: 'manual',
          strategy: 'autocompact',
          messagesAfter: 2,
          tokensBeforeEstimate: 500,
          tokensAfterEstimate: 100,
        }, before);
        addSummary(daemon.sink, snap, [packPiece({ model: before })]);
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
        // 5 input messages minus 1 system minus 1 tool = 3 restored transcript messages (tool folded into assistant tools_json),
        // and the one written since
        expect(restoreRes.restoredMessages).toBe(4);
        const restoredMsgs = daemon.sink.listMessages(sess.id);
        expect(restoredMsgs.slice(0, 3).map((m) => m.role)).toEqual(['user', 'assistant', 'assistant']);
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

  test('daemon integration: drivers.usage/models/auth RPCs, live usage ingestion & per-request AbortSignal cancellation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-mc-daemon-'));
    let usageProbeCount = 0;
    let authLoggedIn = false;
    let resolveApprovalOutcome!: (v: boolean) => void;
    const approvalOutcomePromise = new Promise<boolean>((r) => { resolveApprovalOutcome = r; });
    const mockDriver: import('@goodvibes/driver-core').AgentDriver = {
      id: 'codex',
      displayName: 'Mock Codex Harness',
      capabilities: { streaming: true, tools: true, steer: false, rollback: false, usageProbe: true },
      async probeStatus() {
        return {
          id: 'codex',
          displayName: 'Mock Codex Harness',
          installed: true,
          authenticated: authLoggedIn,
          models: ['openai/gpt-5-codex'],
          capabilities: this.capabilities,
        };
      },
      async probeModels() {
        return { models: [{ id: 'gpt-5-codex', displayName: 'GPT-5 Codex' }] };
      },
      async probeUsage() {
        usageProbeCount += 1;
        return {
          driverId: 'codex',
          available: true,
          summary: `session: ${usageProbeCount * 10}%`,
          windows: [{ label: 'session', usedPct: usageProbeCount * 10 }],
        };
      },
      async authStatus() {
        return {
          driverId: 'codex',
          loggedIn: authLoggedIn,
          supported: true,
        };
      },
      async startAuthLogin() {
        return {
          flowId: 'flow_1',
          status: 'waiting',
          method: 'chatgpt',
          step: { kind: 'page', url: 'https://auth.example.com', bringsBack: 'code' },
          startedAt: Date.now(),
        };
      },
      getAuthFlow: (flowId) => ({ flowId, status: authLoggedIn ? 'signed-in' : 'waiting', method: 'chatgpt', startedAt: 0 }),
      async answerAuthLogin(flowId) {
        authLoggedIn = true;
        return { flowId, status: 'signed-in', method: 'chatgpt', startedAt: Date.now() };
      },
      async cancelAuthLogin() {
        return true;
      },
      async logoutAuth() {
        authLoggedIn = false;
        return { ok: true };
      },
      async startSession(opts) {
        return {
          driverId: 'codex',
          sessionId: opts.sessionId,
          async sendTurn(_prompt, callbacks) {
            callbacks.onUsageLimitsUpdate?.({
              driverId: 'codex',
              available: true,
              partial: true,
              summary: 'session: 77%',
              windows: [{ label: 'session', usedPct: 77 }],
            });
            const reqAbort = new AbortController();
            const pendingApproval = callbacks.onApprovalDetailed!(
              {
                callId: 'mc_req_1',
                toolName: 'exec',
                riskClass: 'exec',
                kind: 'command',
                summary: 'Mock destructive command',
                command: 'rm -rf ./tmp-dir',
                signal: reqAbort.signal,
              },
              reqAbort.signal,
            );
            // Cancel ONLY this approval request's signal — daemon gateToolAction MUST cancel immediately!
            reqAbort.abort();
            const decision = await pendingApproval;
            resolveApprovalOutcome(decision.approved);
            return { content: 'done', cancelled: false };
          },
          async interrupt() {},
          async stop() {},
        };
      },
    };

    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir: dir,
      dbPath: join(dir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      customDrivers: [mockDriver],
    });
    const wsClient = new GoodVibesClient({ wsUrl: daemon.wsUrl, token: daemon.token, reconnect: false });
    try {
      await wsClient.connect();

      const modelsRes = await wsClient.call<{ models: Array<{ id: string }> }>('drivers.models', { driverId: 'codex' });
      expect(modelsRes.models[0]?.id).toBe('gpt-5-codex');

      const usageRes1 = await wsClient.call<{ usage: Array<{ driverId: string; windows: Array<{ usedPct: number }> }> }>('drivers.usage', { driverId: 'codex' });
      expect(usageRes1.usage[0]?.windows[0]?.usedPct).toBe(10);

      const statusBefore = await wsClient.call<{ state: string }>('drivers.auth.status', { driverId: 'codex' });
      expect(statusBefore.state).toBe('signed-out');
      const started = await wsClient.call<{ id: string }>('drivers.auth.start', { driverId: 'codex' });
      expect(started.id).toBe('flow_1');
      const { signIn } = await wsClient.call<{ signIn: { state: string } | null }>('drivers.auth.flow', { id: 'flow_1' });
      expect(signIn?.state).toBe('waiting');
      const answered = await wsClient.call<{ state: string }>('drivers.auth.answer', { id: 'flow_1', answer: { kind: 'text', text: '123456' } });
      expect(answered.state).toBe('signed-in');
      // Another account may be signed in now -> next drivers.usage re-probes (20%)
      const usageAfterAuth = await wsClient.call<{ usage: Array<{ windows: Array<{ label: string; usedPct: number }> }> }>('drivers.usage', { driverId: 'codex' });
      expect(usageAfterAuth.usage[0]?.windows.find((w) => w.label === 'session')?.usedPct).toBe(20);
      expect(usageProbeCount).toBe(2);

      // Run a turn in 'ask' mode so exec requires approval, verify per-request AbortSignal cancels gateToolAction & live usage updates cached window
      const proj = daemon.engine.upsertProject({ name: 'MC Daemon Proj', path: dir });
      const sess = await wsClient.call<{ id: string }>('session.create', {
        projectId: proj.id,
        title: 'MC Daemon Proof',
        driverId: 'codex',
        model: 'openai/gpt-5-codex',
        permissionMode: 'ask',
      });
      await wsClient.call('turn.send', { sessionId: sess.id, content: 'run check' });
      expect(await approvalOutcomePromise).toBe(false);

      const usageAfterTurn = await wsClient.call<{ usage: Array<{ windows: Array<{ label: string; usedPct: number }> }> }>('drivers.usage', { driverId: 'codex' });
      expect(usageAfterTurn.usage[0]?.windows.find((w) => w.label === 'session')?.usedPct).toBe(77);

      const loggedOut = await wsClient.call<{ signedOut: boolean }>('drivers.auth.logout', { driverId: 'codex' });
      expect(loggedOut.signedOut).toBe(true);
      wsClient.disconnect();
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('daemon security: cookie CSRF Origin/Sec-Fetch-Site, /api/logout, /ws?token= rejection, and live update.releasesUrl pause/resume', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-ma-sec-'));
    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir: dir,
      dbPath: join(dir, 'goodvibes.db'),
      writeDiscoveryFile: false,
    });
    try {
      // 1. Mint browser session cookie
      const sessionRes = await fetch(`${daemon.url}/api/browser-session`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${daemon.token}`,
          Origin: daemon.url,
        },
      });
      expect(sessionRes.status).toBe(200);
      const setCookie = sessionRes.headers.get('set-cookie') ?? '';
      const cookiePair = setCookie.split(';')[0] ?? '';
      expect(cookiePair).toContain('gv_session=');

      // 2. Cookie-authenticated RPC WITHOUT Origin header MUST be rejected 403 (CSRF protection)
      const noOriginRpc = await fetch(`${daemon.url}/api/rpc`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookiePair,
        },
        body: JSON.stringify({ method: 'shell.snapshot', params: {} }),
      });
      expect(noOriginRpc.status).toBe(403);

      // 3. Cookie-authenticated GET /api/events with cross-site Sec-Fetch-Site MUST be rejected 403
      const crossSiteSse = await fetch(`${daemon.url}/api/events`, {
        headers: {
          Cookie: cookiePair,
          'Sec-Fetch-Site': 'cross-site',
        },
      });
      expect(crossSiteSse.status).toBe(403);

      // 4. Cookie-authenticated RPC WITH own Origin succeeds
      const okOriginRpc = await fetch(`${daemon.url}/api/rpc`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookiePair,
          Origin: daemon.url,
        },
        body: JSON.stringify({ method: 'shell.snapshot', params: {} }),
      });
      expect(okOriginRpc.status).toBe(200);

      // 5. POST /api/logout immediately revokes the cookie
      const logoutRes = await fetch(`${daemon.url}/api/logout`, {
        method: 'POST',
        headers: {
          Cookie: cookiePair,
          Origin: daemon.url,
        },
      });
      expect(logoutRes.status).toBe(200);
      const afterLogoutRpc = await fetch(`${daemon.url}/api/rpc`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookiePair,
          Origin: daemon.url,
        },
        body: JSON.stringify({ method: 'shell.snapshot', params: {} }),
      });
      expect(afterLogoutRpc.status).toBe(401);

      // 6. /ws?token=<token> query-string token MUST be rejected 401
      const wsQueryRes = await fetch(`${daemon.url}/ws?token=${encodeURIComponent(daemon.token)}`);
      expect(wsQueryRes.status).toBe(401);

      // 7. Live update.releasesUrl disable -> re-enable does not permanently stop autoUpdater
      const disableRes = await fetch(`${daemon.url}/api/rpc`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${daemon.token}`,
        },
        body: JSON.stringify({ method: 'settings.set', params: { key: 'update.releasesUrl', value: '' } }),
      });
      expect(disableRes.status).toBe(200);
      const enableRes = await fetch(`${daemon.url}/api/rpc`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${daemon.token}`,
        },
        body: JSON.stringify({ method: 'settings.set', params: { key: 'update.releasesUrl', value: 'https://93.184.216.34/releases.json' } }),
      });
      expect(enableRes.status).toBe(200);
      const updStatus = await fetch(`${daemon.url}/api/rpc`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${daemon.token}`,
        },
        body: JSON.stringify({ method: 'daemon.update.status', params: {} }),
      });
      expect(updStatus.status).toBe(200);
      const updJson = await updStatus.json() as { ok: boolean; result: { enabled: boolean; paused: boolean } };
      expect(updJson.ok).toBe(true);
      expect(updJson.result.paused).toBe(false);

      // 8. POST /api/logout immediately terminates live cookie-authenticated WS & SSE connections!
      const s2Res = await fetch(`${daemon.url}/api/browser-session`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${daemon.token}`, Origin: daemon.url },
      });
      expect(s2Res.status).toBe(200);
      expect(s2Res.headers.get('cache-control')).toBe('no-store');
      const cookie2 = (s2Res.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
      const sseController = new AbortController();
      const liveSse = await fetch(`${daemon.url}/api/events`, {
        headers: { Cookie: cookie2, Origin: daemon.url },
        signal: sseController.signal,
      });
      expect(liveSse.status).toBe(200);
      const sseReader = liveSse.body!.getReader();
      const firstChunk = await sseReader.read();
      expect(firstChunk.done).toBe(false);

      const logout2 = await fetch(`${daemon.url}/api/logout`, {
        method: 'POST',
        headers: { Cookie: cookie2, Origin: daemon.url },
      });
      expect(logout2.status).toBe(200);
      expect(logout2.headers.get('cache-control')).toBe('no-store');
      // After logout, the open SSE stream MUST close promptly. What was written before still comes.
      while (!(await sseReader.read()).done);
      sseController.abort();

      // 9. DaemonAutoUpdater passes stopStarted=false when no requestRestart is configured,
      //    and stopStarted=true when stopGracefully() or requestRestart() fails after orderly shutdown begins
      const noRestartBin = join(dir, 'no-restart-bin');
      writeFileSync(noRestartBin, 'v4.0.0', 'utf8');
      const nrBytes = new TextEncoder().encode('#!/bin/sh\necho goodvibes-daemon 4.4.0\n');
      const nrSha = createHash('sha256').update(nrBytes).digest('hex');
      let nrStopCalled = 0;
      let nrHandoverArgs: { reason: string; stopStarted: boolean } | undefined;
      const nrUpdater = new DaemonAutoUpdater({
        enabled: true,
        currentVersion: '4.0.0',
        binaryPath: noRestartBin,
        releasesLatestUrl: 'https://93.184.216.34/releases/latest',
        isIdle: () => true,
        stopGracefully: () => { nrStopCalled += 1; },
        onIncompleteHandover: (reason, stopStarted) => { nrHandoverArgs = { reason, stopStarted }; },
        fetchImpl: (async (input: string | URL | Request): Promise<Response> => {
          const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          if (u.endsWith('/latest')) {
            return Response.json({ version: '4.4.0', assetUrl: 'https://93.184.216.34/bin', sha256: nrSha });
          }
          return new Response(nrBytes, { status: 200 });
        }) as typeof fetch,
      });
      const nrRes = await nrUpdater.checkNow();
      expect(nrRes.status).toBe('handover-incomplete');
      expect(nrStopCalled).toBe(0);
      expect(nrHandoverArgs?.stopStarted).toBe(false);

      const stopFailBin = join(dir, 'stop-fail-bin');
      writeFileSync(stopFailBin, 'v4.0.0', 'utf8');
      let stopFailHandover: { reason: string; stopStarted: boolean } | undefined;
      const stopFailUpdater = new DaemonAutoUpdater({
        enabled: true,
        currentVersion: '4.0.0',
        binaryPath: stopFailBin,
        releasesLatestUrl: 'https://93.184.216.34/releases/latest',
        isIdle: () => true,
        stopGracefully: async () => { throw new Error('stopGracefully failed mid-teardown'); },
        requestRestart: () => ({ ok: true }),
        onIncompleteHandover: (reason, stopStarted) => { stopFailHandover = { reason, stopStarted }; },
        fetchImpl: (async (input: string | URL | Request): Promise<Response> => {
          const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          if (u.endsWith('/latest')) {
            return Response.json({ version: '4.4.0', assetUrl: 'https://93.184.216.34/bin', sha256: nrSha });
          }
          return new Response(nrBytes, { status: 200 });
        }) as typeof fetch,
      });
      const stopFailRes = await stopFailUpdater.checkNow();
      expect(stopFailRes.status).toBe('handover-incomplete');
      expect(stopFailHandover?.stopStarted).toBe(true);
      expect(stopFailHandover?.reason).toContain('stopGracefully failed mid-teardown');

      const restartThrowBin = join(dir, 'restart-throw-bin');
      writeFileSync(restartThrowBin, 'v4.0.0', 'utf8');
      let restartThrowHandover: { reason: string; stopStarted: boolean } | undefined;
      const restartThrowUpdater = new DaemonAutoUpdater({
        enabled: true,
        currentVersion: '4.0.0',
        binaryPath: restartThrowBin,
        releasesLatestUrl: 'https://93.184.216.34/releases/latest',
        isIdle: () => true,
        stopGracefully: () => {},
        requestRestart: async () => { throw new Error('restart transport down'); },
        onIncompleteHandover: (reason, stopStarted) => { restartThrowHandover = { reason, stopStarted }; },
        fetchImpl: (async (input: string | URL | Request): Promise<Response> => {
          const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          if (u.endsWith('/latest')) {
            return Response.json({ version: '4.4.0', assetUrl: 'https://93.184.216.34/bin', sha256: nrSha });
          }
          return new Response(nrBytes, { status: 200 });
        }) as typeof fetch,
      });
      const restartThrowRes = await restartThrowUpdater.checkNow();
      expect(restartThrowRes.status).toBe('handover-incomplete');
      expect(restartThrowHandover?.stopStarted).toBe(true);
      expect(restartThrowHandover?.reason).toContain('restart transport down');

      // 10. G-R3 #1 + A-R4 #3: Tauri Desktop CORS preflight, single-use /api/ws-ticket upgrade, and settings.delete session.overrides.* guard
      const tauriPreflight = await fetch(`${daemon.url}/api/rpc`, {
        method: 'OPTIONS',
        headers: { Origin: 'tauri://localhost', 'Access-Control-Request-Method': 'POST' },
      });
      expect(tauriPreflight.status).toBe(204);
      expect(tauriPreflight.headers.get('access-control-allow-origin')).toBe('tauri://localhost');

      const evilPreflight = await fetch(`${daemon.url}/api/rpc`, {
        method: 'OPTIONS',
        headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' },
      });
      expect(evilPreflight.status).toBe(403);

      const ticketRes = await fetch(`${daemon.url}/api/ws-ticket`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${daemon.token}`, Origin: 'tauri://localhost' },
      });
      expect(ticketRes.status).toBe(200);
      expect(ticketRes.headers.get('access-control-allow-origin')).toBe('tauri://localhost');
      const ticketBody = await ticketRes.json() as { ok: boolean; ticket: string };
      expect(ticketBody.ok).toBe(true);
      expect(ticketBody.ticket.length).toBeGreaterThan(16);

      // Ticket redeems once over WS subprotocol and replay is rejected 401
      const wsWithTicket = new (WebSocket as unknown as new (url: string, opts?: { protocols?: string[]; headers?: Record<string, string> }) => WebSocket)(
        daemon.wsUrl,
        { protocols: ['goodvibes-v4', `gv-ticket.${ticketBody.ticket}`], headers: { Origin: 'tauri://localhost' } },
      );
      await new Promise<void>((resolve, reject) => {
        wsWithTicket.addEventListener('open', () => resolve(), { once: true });
        wsWithTicket.addEventListener('error', () => reject(new Error('WS ticket connect failed')), { once: true });
      });
      wsWithTicket.close();
      const replayRes = await fetch(`${daemon.url}/ws`, {
        headers: {
          Origin: 'tauri://localhost',
          'Sec-WebSocket-Protocol': `goodvibes-v4, gv-ticket.${ticketBody.ticket}`,
        },
      });
      expect(replayRes.status).toBe(401);

      // A-R4 #3: settings.delete refuses session.overrides.*
      const delOverrideRes = await fetch(`${daemon.url}/api/rpc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${daemon.token}` },
        body: JSON.stringify({ method: 'settings.delete', params: { key: 'session.overrides.s1' } }),
      });
      const delOverrideBody = await delOverrideRes.json() as { ok: boolean; message?: string; error?: string | { message?: string } };
      expect(delOverrideBody.ok).toBe(false);
      const delErrMsg = typeof delOverrideBody.error === 'string'
        ? delOverrideBody.error
        : (delOverrideBody.error?.message ?? delOverrideBody.message ?? '');
      expect(delErrMsg).toContain('What is set for a chat is changed in that chat');

      // 11. A-R5 #1: /ws with BOTH Cookie and Sec-WebSocket-Protocol: goodvibes-v4, gv-ticket.<t> negotiates goodvibes-v4 AND consumes ticket
      const browserSessRes = await fetch(`${daemon.url}/api/browser-session`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${daemon.token}`, Origin: daemon.url },
      });
      expect(browserSessRes.status).toBe(200);
      const setCookieHeader = browserSessRes.headers.get('set-cookie') ?? '';
      const dualCookiePair = setCookieHeader.split(';')[0] ?? '';
      expect(dualCookiePair.startsWith('gv_session=')).toBe(true);

      const ticket2Res = await fetch(`${daemon.url}/api/ws-ticket`, {
        method: 'POST',
        headers: { Cookie: dualCookiePair, Origin: daemon.url },
      });
      expect(ticket2Res.status).toBe(200);
      const ticket2Body = await ticket2Res.json() as { ok: boolean; ticket: string };

      const wsDual = new (WebSocket as unknown as new (url: string, opts?: { protocols?: string[]; headers?: Record<string, string> }) => WebSocket)(
        daemon.wsUrl,
        {
          protocols: ['goodvibes-v4', `gv-ticket.${ticket2Body.ticket}`],
          headers: { Origin: daemon.url, Cookie: dualCookiePair },
        },
      );
      await new Promise<void>((resolve, reject) => {
        wsDual.addEventListener('open', () => resolve(), { once: true });
        wsDual.addEventListener('error', () => reject(new Error('WS dual cookie+ticket connect failed')), { once: true });
      });
      expect(wsDual.protocol).toBe('goodvibes-v4');
      wsDual.close();

      // Replaying ticket2 without cookie must be rejected 401 (strictly single-use even when cookie was present)
      const ticket2Replay = await fetch(`${daemon.url}/ws`, {
        headers: {
          Origin: daemon.url,
          'Sec-WebSocket-Protocol': `goodvibes-v4, gv-ticket.${ticket2Body.ticket}`,
        },
      });
      expect(ticket2Replay.status).toBe(401);

      // 12. A-R5 #6: GET /api/events?domains=nonexistent returns 400 WITH CORS headers
      const badDomRes = await fetch(`${daemon.url}/api/events?domains=nonexistent`, {
        headers: { Authorization: `Bearer ${daemon.token}`, Origin: 'tauri://localhost' },
      });
      expect(badDomRes.status).toBe(400);
      expect(badDomRes.headers.get('access-control-allow-origin')).toBe('tauri://localhost');
      expect(badDomRes.headers.get('vary')).toBe('Origin');

      // 13. A-R5 #2: DaemonAutoUpdater.stop() blocks checkNow() and aborts in-flight download without leaving .staged file
      let stoppedFetchCount = 0;
      const stoppedBin = join(dir, 'stopped-bin');
      writeFileSync(stoppedBin, 'v4.0.0', 'utf8');
      const stoppedUpdater = new DaemonAutoUpdater({
        enabled: true,
        currentVersion: '4.0.0',
        binaryPath: stoppedBin,
        releasesLatestUrl: 'https://93.184.216.34/releases/latest',
        isIdle: () => true,
        fetchImpl: (async (): Promise<Response> => {
          stoppedFetchCount += 1;
          return Response.json({ version: '4.5.0', assetUrl: 'https://93.184.216.34/bin', sha256: nrSha });
        }) as unknown as typeof fetch,
      });
      stoppedUpdater.stop();
      const afterStopRes = await stoppedUpdater.checkNow();
      expect(afterStopRes.status).toBe('disabled');
      expect(stoppedFetchCount).toBe(0);

      let releaseMidDownload!: () => void;
      const midDownloadStarted = new Promise<void>((resolve) => { releaseMidDownload = resolve; });
      const abortBin = join(dir, 'abort-bin');
      writeFileSync(abortBin, 'v4.0.0', 'utf8');
      let downloadAborted = false;
      const abortUpdater = new DaemonAutoUpdater({
        enabled: true,
        currentVersion: '4.0.0',
        binaryPath: abortBin,
        releasesLatestUrl: 'https://93.184.216.34/releases/latest',
        isIdle: () => true,
        fetchImpl: (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
          const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          if (u.endsWith('/latest')) {
            return Response.json({ version: '4.5.0', assetUrl: 'https://93.184.216.34/bin', sha256: nrSha });
          }
          releaseMidDownload();
          return new Promise<Response>((_res, rej) => {
            init?.signal?.addEventListener('abort', () => {
              downloadAborted = true;
              rej(new Error('aborted'));
            }, { once: true });
          });
        }) as typeof fetch,
      });
      const checkP = abortUpdater.checkNow();
      await midDownloadStarted;
      abortUpdater.stop();
      const midRes = await checkP;
      expect(midRes.status).toBe('disabled');
      expect(downloadAborted).toBe(true);
      expect(readdirSync(dir).some((f) => f.startsWith('abort-bin.staged.'))).toBe(false);

      // 14. A-R7 #2: session.rewind refuses non-idle sessions
      const rwProj = daemon.engine.upsertProject({ name: 'rw-nonidle', path: dir });
      const rwSess = daemon.engine.createSession({ projectId: rwProj.id, title: 'Running Session' });
      daemon.sink.commit([
        {
          sessionId: rwSess.id,
          event: {
            type: 'message.upserted',
            message: {
              id: 'm_rw_anchor_daemon',
              sessionId: rwSess.id,
              role: 'user',
              content: 'hi',
              deliveryState: 'sent',
              createdAt: Date.now() - 5,
              updatedAt: Date.now() - 5,
            },
          },
        },
        {
          sessionId: rwSess.id,
          event: {
            type: 'turn.started',
            sessionId: rwSess.id,
            turnId: 't_rw_daemon',
            userMessageId: 'u_rw_daemon',
            assistantMessageId: 'a_rw_daemon',
            driverId: 'native',
          },
        },
      ]);
      const rwRes = await fetch(`${daemon.url}/api/rpc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${daemon.token}` },
        body: JSON.stringify({
          method: 'session.rewind',
          params: { sessionId: rwSess.id, upToMessageId: 'm_rw_anchor_daemon' },
        }),
      });
      const rwBody = await rwRes.json() as { ok: boolean; error?: string | { message?: string }; message?: string };
      expect(rwBody.ok).toBe(false);
      const rwErr = typeof rwBody.error === 'string' ? rwBody.error : (rwBody.error?.message ?? rwBody.message ?? '');
      expect(rwErr).toContain('A reply is still running in this chat');

      // 15. G-R5 #5a: Origin allowlist rejects malformed / non-serialized Origins (paths, credentials, queries, trailing slash)
      const badOrigins = [
        'tauri://localhost/evil',
        'tauri://localhost?x=1',
        'tauri://localhost#frag',
        `${daemon.url}/`,
        `${daemon.url}/subpath`,
        daemon.url.replace('http://', 'http://user:pass@'),
        `${daemon.url}?q=1`,
      ];
      for (const badOrigin of badOrigins) {
        const res = await fetch(`${daemon.url}/api/browser-session`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${daemon.token}`, Origin: badOrigin },
        });
        expect(res.status).toBe(403);
      }
      const okTauri = await fetch(`${daemon.url}/api/browser-session`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${daemon.token}`, Origin: 'tauri://localhost' },
      });
      expect(okTauri.status).toBe(200);

      // 16. D-R6 #7/#9 & D-R7 #8: narrowSessionCeiling clamps autonomyLevel against global hostAutonomy & preserves when within host ceiling; session.setOverrides rejects conflicts without evicting
      const ovSess = daemon.engine.createSession({ projectId: rwProj.id, title: 'Autonomy Override Session' });
      const setHighRes = await fetch(`${daemon.url}/api/rpc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${daemon.token}` },
        body: JSON.stringify({ method: 'session.setOverrides', params: { sessionId: ovSess.id, autonomyLevel: 'high' } }),
      });
      expect((await setHighRes.json() as { ok: boolean }).ok).toBe(true);
      expect(daemon.engine.getSessionOverrides(ovSess.id)?.autonomyLevel).toBe('high');
      // Under default global hostAutonomy ('medium'), fork clamps autonomyLevel down to 'medium' (D-R7 #8)
      const clampedForkRes = await fetch(`${daemon.url}/api/rpc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${daemon.token}` },
        body: JSON.stringify({ method: 'session.fork', params: { sessionId: ovSess.id, title: 'Forked Clamped' } }),
      });
      const clampedForkBody = await clampedForkRes.json() as { ok: boolean; result?: { id?: string } };
      expect(clampedForkBody.ok).toBe(true);
      expect(daemon.engine.getSessionOverrides(clampedForkBody.result?.id ?? '')?.autonomyLevel).toBe('medium');
      // When global hostAutonomy is 'high', fork & turnInputParty-only tightening preserve autonomyLevel='high'
      await fetch(`${daemon.url}/api/rpc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${daemon.token}` },
        body: JSON.stringify({ method: 'autonomy.set', params: { level: 'high' } }),
      });
      const forkRes = await fetch(`${daemon.url}/api/rpc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${daemon.token}` },
        body: JSON.stringify({ method: 'session.fork', params: { sessionId: ovSess.id, title: 'Forked High' } }),
      });
      const forkBody = await forkRes.json() as { ok: boolean; result?: { id?: string } };
      expect(forkBody.ok).toBe(true);
      const forkedId = forkBody.result?.id ?? '';
      expect(forkedId).toBeTruthy();
      expect(daemon.engine.getSessionOverrides(forkedId)?.autonomyLevel).toBe('high');
      // Tightening turnInputParty only preserves autonomyLevel='high'
      await fetch(`${daemon.url}/api/rpc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${daemon.token}` },
        body: JSON.stringify({
          method: 'session.tightenCeiling',
          params: { sessionId: forkedId, turnInputParty: { party: 'other', who: 'guest' } },
        }),
      });
      expect(daemon.engine.getSessionOverrides(forkedId)?.autonomyLevel).toBe('high');
      expect(daemon.engine.getSessionOverrides(forkedId)?.turnInputParty?.party).toBe('other');
      // Tightening permissionMode to 'ask' clamps autonomyLevel to 'low'
      await fetch(`${daemon.url}/api/rpc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${daemon.token}` },
        body: JSON.stringify({
          method: 'session.tightenCeiling',
          params: { sessionId: forkedId, permissionMode: 'ask' },
        }),
      });
      expect(daemon.engine.getSessionOverrides(forkedId)?.permissionMode).toBe('ask');
      expect(daemon.engine.getSessionOverrides(forkedId)?.autonomyLevel).toBe('low');
      // Conflicting override returns error cleanly
      const conflictRes = await fetch(`${daemon.url}/api/rpc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${daemon.token}` },
        body: JSON.stringify({
          method: 'session.setOverrides',
          params: { sessionId: ovSess.id, permissionMode: 'ask', autonomyLevel: 'high' },
        }),
      });
      const conflictBody = await conflictRes.json() as { ok: boolean };
      expect(conflictBody.ok).toBe(false);
      expect(daemon.engine.getSessionOverrides(ovSess.id)?.autonomyLevel).toBe('high');
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
