import { createHash } from 'node:crypto';
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EventEnvelope } from '@goodvibes/contracts';
import type { AgentDriver } from '@goodvibes/driver-core';
import type { NativeAgentDriver } from '@goodvibes/driver-native';
import { RELAY_VIA_HEADER } from '@goodvibes/mod-remote-access';
import { DaemonAutoUpdater } from './auto-updater.ts';
import { isValidWildcardOriginPattern, startDaemon } from './server.ts';

async function callRpc<T = unknown>(
  url: string,
  token: string,
  method: string,
  params?: unknown,
  extraHeaders?: Record<string, string>,
): Promise<{ readonly ok: boolean; readonly status: number; readonly result?: T; readonly message?: string; readonly code?: string }> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
    ...(extraHeaders ?? {}),
  };
  const res = await fetch(`${url}/api/rpc`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ method, params }),
  });
  const rawText = await res.text();
  try {
    const body = JSON.parse(rawText) as { ok: boolean; result?: T; message?: string; code?: string };
    return { ...body, status: res.status };
  } catch {
    return { ok: false, status: res.status, message: rawText };
  }
}

function extractSessionCookie(res: Response): string {
  const raw = res.headers.get('set-cookie') ?? '';
  return raw.split(';')[0] ?? '';
}

async function openAuthenticatedWs(wsUrl: string, headers: Record<string, string>): Promise<WebSocket> {
  const ws = new (WebSocket as unknown as new (url: string, opts?: { headers?: Record<string, string> }) => WebSocket)(
    wsUrl,
    { headers },
  );
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener('open', () => resolve(), { once: true });
    ws.addEventListener('error', () => reject(new Error('WS failed to open')), { once: true });
  });
  return ws;
}

function waitForEvent(
  sink: { subscribe: (fn: (env: EventEnvelope) => void) => () => void },
  predicate: (env: EventEnvelope) => boolean,
): Promise<EventEnvelope> {
  return new Promise<EventEnvelope>((resolve) => {
    const unsub = sink.subscribe((env) => {
      if (predicate(env)) {
        unsub();
        resolve(env);
      }
    });
  });
}

describe('Milestone K Worker K-C — Area 8 & Milestone J burn-down + model-free autonomy fallback', () => {
  test('[A8-R12-1] update.releasesUrl distinguishes unset vs explicitly cleared null/empty, and scheduleSuspended blocks rescheduling without clearing post-swap paused', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-mk-a8r12-1-'));
    const dataDir = join(dir, 'data');
    const binPath = join(dir, 'goodvibes-daemon');
    writeFileSync(binPath, 'v1-binary');
    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      autoUpdate: {
        binaryPath: binPath,
        releasesLatestUrl: 'https://93.184.216.34/releases/latest',
        firstCheckDelayMs: 600_000,
        checkIntervalMs: 600_000,
      },
    });
    try {
      // Unset setting falls back to options.autoUpdate.releasesLatestUrl
      const initial = await callRpc<{ enabled: boolean }>(daemon.url, daemon.token, 'daemon.update.status', {});
      expect(initial.ok).toBe(true);
      expect(initial.result?.enabled).toBe(true);

      // Explicitly clearing update.releasesUrl to null MUST disable auto-updater (NOT fall back to options.autoUpdate.releasesLatestUrl)
      const clearNull = await callRpc(daemon.url, daemon.token, 'settings.set', { key: 'update.releasesUrl', value: null });
      expect(clearNull.ok).toBe(true);
      const afterNull = await callRpc<{ enabled: boolean }>(daemon.url, daemon.token, 'daemon.update.status', {});
      expect(afterNull.ok).toBe(true);
      expect(afterNull.result?.enabled).toBe(false);
      const checkDisabled = await callRpc<{ status: string }>(daemon.url, daemon.token, 'daemon.update.check', {});
      expect(checkDisabled.ok).toBe(true);
      expect(checkDisabled.result?.status).toBe('disabled');

      // Explicitly clearing update.releasesUrl to "" MUST also keep it disabled
      const clearEmpty = await callRpc(daemon.url, daemon.token, 'settings.set', { key: 'update.releasesUrl', value: '' });
      expect(clearEmpty.ok).toBe(true);
      const afterEmpty = await callRpc<{ enabled: boolean }>(daemon.url, daemon.token, 'daemon.update.status', {});
      expect(afterEmpty.result?.enabled).toBe(false);

      // Deleting the setting restores fallback to options.autoUpdate.releasesLatestUrl
      const delRes = await callRpc(daemon.url, daemon.token, 'settings.delete', { key: 'update.releasesUrl' });
      expect(delRes.ok).toBe(true);
      const afterDelete = await callRpc<{ enabled: boolean }>(daemon.url, daemon.token, 'daemon.update.status', {});
      expect(afterDelete.result?.enabled).toBe(true);
    } finally {
      await daemon.stop();
    }

    // Unit proof for scheduleSuspended vs post-swap paused in DaemonAutoUpdater:
    let fetchCount = 0;
    let releaseFirstFetch: (() => void) | undefined;
    let notifyFirstFetchStarted: (() => void) | undefined;
    const firstFetchStarted = new Promise<void>((resolve) => { notifyFirstFetchStarted = resolve; });
    const firstFetchGate = new Promise<void>((resolve) => { releaseFirstFetch = resolve; });

    const updater = new DaemonAutoUpdater({
      currentVersion: '4.0.0',
      binaryPath: binPath,
      releasesLatestUrl: 'https://93.184.216.34/releases/latest',
      firstCheckDelayMs: 10,
      checkIntervalMs: 1_000,
      isIdle: () => true,
      fetchImpl: async () => {
        fetchCount += 1;
        if (fetchCount === 1) {
          notifyFirstFetchStarted?.();
          await firstFetchGate;
        }
        return new Response(JSON.stringify({ tag_name: 'v4.0.0', assets: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    try {
      updater.start();
      await firstFetchStarted;
      // Pause while first scheduled checkNow() is in-flight
      updater.pause();
      // paused status MUST remain false (scheduleSuspended is separate from post-swap paused)
      expect(updater.getStatus().paused).toBe(false);
      releaseFirstFetch?.();
      // Let the in-flight checkNow settle via microtasks + checkNow join
      await updater.checkNow();
      // Internal timer MUST stay null because scheduleSuspended prevented .then() from rescheduling
      const internalTimerAfterPause = (updater as unknown as { timer: unknown }).timer;
      expect(internalTimerAfterPause).toBeNull();

      // Re-starting clears scheduleSuspended and schedules again
      updater.start();
      const internalTimerAfterResume = (updater as unknown as { timer: unknown }).timer;
      expect(internalTimerAfterResume).not.toBeNull();
      updater.pause();
      expect((updater as unknown as { timer: unknown }).timer).toBeNull();
    } finally {
      updater.stop();
    }

    // Post-swap `paused` guard MUST NEVER be reset by pause() + start()
    const bin2 = join(dir, 'goodvibes-daemon-swap');
    writeFileSync(bin2, 'old-binary');
    const newBinPayload = Buffer.from('new-binary-v4.1.0');
    const newSha = createHash('sha256').update(newBinPayload).digest('hex');
    const assetName = 'goodvibes-test-bin';
    const swapUpdater = new DaemonAutoUpdater({
      currentVersion: '4.0.0',
      binaryPath: bin2,
      assetName,
      releasesLatestUrl: 'https://93.184.216.34/releases/latest',
      firstCheckDelayMs: 1_000,
      checkIntervalMs: 1_000,
      isIdle: () => true,
      requestRestart: async () => ({ ok: false, reason: 'supervisor missing' }),
      fetchImpl: async (input) => {
        const u = String(input);
        if (u.endsWith('/releases/latest')) {
          return new Response(JSON.stringify({
            tag_name: 'v4.1.0',
            assets: [
              { name: assetName, browser_download_url: `https://93.184.216.34/assets/${assetName}` },
              { name: 'SHA256SUMS', browser_download_url: 'https://93.184.216.34/assets/SHA256SUMS' },
            ],
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (u.endsWith('/SHA256SUMS')) {
          return new Response(`${newSha}  ${assetName}\n`, { status: 200 });
        }
        return new Response(newBinPayload, { status: 200 });
      },
    });
    try {
      const outcome = await swapUpdater.checkNow();
      expect(outcome.status).toBe('handover-incomplete');
      expect(swapUpdater.getStatus().paused).toBe(true);
      swapUpdater.pause();
      swapUpdater.start();
      // Post-swap paused MUST stay true and no timer may be scheduled!
      expect(swapUpdater.getStatus().paused).toBe(true);
      expect((swapUpdater as unknown as { timer: unknown }).timer).toBeNull();
      expect((await swapUpdater.checkNow()).status).toBe('paused');
    } finally {
      swapUpdater.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('[A8-R12-2] deleting a session cleans up its pre-compaction snapshots in memory and on disk while preserving other sessions', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-mk-a8r12-2-'));
    const dataDir = join(dir, 'data');
    const wsDir = join(dir, 'ws');
    mkdirSync(wsDir, { recursive: true });
    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
    });
    try {
      const proj = daemon.engine.upsertProject({ name: 'SnapCleanup', path: wsDir });
      const s1 = daemon.engine.createSession({ projectId: proj.id, title: 'ToDelete' });
      const s2 = daemon.engine.createSession({ projectId: proj.id, title: 'ToKeep' });
      const nativeDriver = daemon.drivers.get('native') as NativeAgentDriver | undefined;
      expect(nativeDriver).toBeDefined();

      const now = Date.now();
      const snap1 = nativeDriver!.compactionSnapshots.save({
        sessionId: s1.id,
        timestamp: now,
        trigger: 'manual',
        strategy: 'autocompact',
        messagesBefore: 1,
        messagesAfter: 1,
        tokensBeforeEstimate: 100,
        tokensAfterEstimate: 50,
        before: [{ role: 'user', content: 'session 1 secret content' }],
      });
      const snap2 = nativeDriver!.compactionSnapshots.save({
        sessionId: s2.id,
        timestamp: now + 1,
        trigger: 'manual',
        strategy: 'autocompact',
        messagesBefore: 1,
        messagesAfter: 1,
        tokensBeforeEstimate: 100,
        tokensAfterEstimate: 50,
        before: [{ role: 'user', content: 'session 2 retained content' }],
      });

      const snapDir = join(dataDir, 'compaction-snapshots');
      expect(existsSync(snapDir)).toBe(true);
      const filesBefore = readdirSync(snapDir);
      expect(filesBefore.some((f) => f.includes(snap1.snapshotId))).toBe(true);
      expect(filesBefore.some((f) => f.includes(snap2.snapshotId))).toBe(true);
      expect(nativeDriver!.compactionSnapshots.list(s1.id).length).toBe(1);

      const delRes = await callRpc(daemon.url, daemon.token, 'session.delete', { sessionId: s1.id });
      expect(delRes.ok).toBe(true);

      // Deleted session snapshots MUST be gone from BOTH memory and disk
      expect(nativeDriver!.compactionSnapshots.list(s1.id).length).toBe(0);
      const listS1 = await callRpc<{ snapshots: unknown[] }>(daemon.url, daemon.token, 'compaction.snapshots', {
        sessionId: s1.id,
      });
      expect(listS1.ok).toBe(true);
      expect(listS1.result?.snapshots.length).toBe(0);
      const filesAfter = readdirSync(snapDir);
      expect(filesAfter.some((f) => f.includes(snap1.snapshotId))).toBe(false);

      // Other session snapshot MUST still exist in memory and on disk
      expect(nativeDriver!.compactionSnapshots.list(s2.id).length).toBe(1);
      expect(filesAfter.some((f) => f.includes(snap2.snapshotId))).toBe(true);
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('[A8-R12-3] activeDriverSessions tracks systemPrompt on cache reuse and restarts on concurrent systemPrompt/reasoning changes during startSession', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-mk-a8r12-3-'));
    const dataDir = join(dir, 'data');
    const wsDir = join(dir, 'ws');
    mkdirSync(wsDir, { recursive: true });

    const startedCalls: Array<{ readonly systemPrompt?: string | undefined; readonly reasoningEffort?: string | undefined; stopped: boolean }> = [];
    let pauseNextStart = false;
    let notifyPausedStart: (() => void) | undefined;
    let releasePausedStart: (() => void) | undefined;

    const stubDriver: AgentDriver = {
      id: 'native',
      displayName: 'Prompt & Reasoning Boundary Stub',
      capabilities: { streaming: true, tools: false, steer: false, rollback: false, usageProbe: false },
      async probeStatus() {
        return {
          id: 'native',
          displayName: this.displayName,
          installed: true,
          authenticated: true,
          models: ['stub-model'],
          capabilities: this.capabilities,
        };
      },
      async startSession(opts) {
        const record = {
          systemPrompt: opts.systemPrompt,
          reasoningEffort: opts.reasoningEffort,
          stopped: false,
        };
        startedCalls.push(record);
        if (pauseNextStart) {
          pauseNextStart = false;
          notifyPausedStart?.();
          await new Promise<void>((resolve) => { releasePausedStart = resolve; });
        }
        return {
          driverId: 'native',
          sessionId: opts.sessionId,
          async sendTurn() {
            return { content: `ok:${opts.reasoningEffort ?? 'none'}`, cancelled: false };
          },
          async interrupt() {},
          async stop() {
            record.stopped = true;
          },
        };
      },
    };

    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      customDrivers: [stubDriver],
    });
    try {
      const proj = daemon.engine.upsertProject({ name: 'PromptCacheProj', path: wsDir });
      const sess = daemon.engine.createSession({ projectId: proj.id, title: 'CacheTest', model: 'stub-model' });

      // Turn 1 starts session with initial profile
      await callRpc(daemon.url, daemon.token, 'settings.set', { key: 'owner.profileMarkdown', value: 'PROFILE_ALPHA' });
      const done1 = waitForEvent(daemon.sink, (e) => e.event.type === 'turn.completed' && e.sessionId === sess.id);
      daemon.engine.sendMessage(sess.id, 'turn 1');
      await done1;
      expect(startedCalls.length).toBe(1);
      expect(startedCalls[0]?.systemPrompt).toContain('PROFILE_ALPHA');

      // Turn 2 with unchanged profile reuses the cached session
      const done2 = waitForEvent(daemon.sink, (e) => e.event.type === 'turn.completed' && e.sessionId === sess.id);
      daemon.engine.sendMessage(sess.id, 'turn 2');
      await done2;
      expect(startedCalls.length).toBe(1);

      // Mutate owner.profileMarkdown (changes computed systemPrompt without session.setOverrides): MUST NOT reuse cached session!
      await callRpc(daemon.url, daemon.token, 'settings.set', { key: 'owner.profileMarkdown', value: 'PROFILE_BETA' });
      const done3 = waitForEvent(daemon.sink, (e) => e.event.type === 'turn.completed' && e.sessionId === sess.id);
      daemon.engine.sendMessage(sess.id, 'turn 3');
      await done3;
      expect(startedCalls.length).toBe(2);
      expect(startedCalls[0]?.stopped).toBe(true);
      expect(startedCalls[1]?.systemPrompt).toContain('PROFILE_BETA');

      // Concurrent systemPrompt + reasoning change mid-startSession MUST trigger boundaryChanged retry and stop stale attempt
      const sess2 = daemon.engine.createSession({ projectId: proj.id, title: 'ConcurrentStartup', model: 'stub-model' });
      pauseNextStart = true;
      const pausedStarted = new Promise<void>((resolve) => { notifyPausedStart = resolve; });
      const done4 = waitForEvent(daemon.sink, (e) => e.event.type === 'turn.completed' && e.sessionId === sess2.id);
      daemon.engine.sendMessage(sess2.id, 'turn concurrent');
      await pausedStarted;
      await callRpc(daemon.url, daemon.token, 'settings.set', { key: 'owner.profileMarkdown', value: 'PROFILE_GAMMA' });
      await callRpc(daemon.url, daemon.token, 'settings.set', { key: 'model.reasoningEffort', value: 'high' });
      releasePausedStart?.();
      await done4;

      expect(startedCalls.length).toBe(4);
      expect(startedCalls[2]?.systemPrompt).toContain('PROFILE_BETA');
      expect(startedCalls[2]?.stopped).toBe(true);
      expect(startedCalls[3]?.systemPrompt).toContain('PROFILE_GAMMA');
      expect(startedCalls[3]?.reasoningEffort).toBe('high');
      expect(startedCalls[3]?.stopped).toBe(false);
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('[A8-R12-4] rejects multi-tenant tunnel/tailnet wildcard suffixes and trailing/double-dot bypasses while preserving 3-label tailnets', async () => {
    const disallowed = [
      'ts.net',
      'trycloudflare.com',
      'ngrok.io',
      'ngrok-free.app',
      'ngrok.app',
      'duckdns.org',
      'nip.io',
      'sslip.io',
      'xip.io',
      'azurestaticapps.net',
      'koyeb.app',
      'glitch.me',
      'replit.dev',
      'replit.app',
    ];
    for (const suffix of disallowed) {
      expect(isValidWildcardOriginPattern(`https://*.${suffix}`)).toBe(false);
      expect(isValidWildcardOriginPattern(`*.${suffix}`)).toBe(false);
      // Trailing-dot adversarial bypass MUST also fail
      expect(isValidWildcardOriginPattern(`https://*.${suffix}.`)).toBe(false);
    }
    expect(isValidWildcardOriginPattern('https://*.example..com')).toBe(false);
    expect(isValidWildcardOriginPattern('https://*..example.com')).toBe(false);
    // 3-label tenant tailnet and regular owned domains MUST remain valid
    expect(isValidWildcardOriginPattern('https://*.my-tailnet.ts.net')).toBe(true);
    expect(isValidWildcardOriginPattern('https://*.example.com')).toBe(true);

    // Also verify live settings.set enforcement
    const dir = mkdtempSync(join(tmpdir(), 'gv-mk-a8r12-4-'));
    const dataDir = join(dir, 'data');
    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
    });
    try {
      const badTsNet = await callRpc(daemon.url, daemon.token, 'settings.set', {
        key: 'remote.allowedOrigins',
        value: ['https://*.ts.net'],
      });
      expect(badTsNet.ok).toBe(false);

      const badTrailingDot = await callRpc(daemon.url, daemon.token, 'settings.set', {
        key: 'remote.allowedOrigins',
        value: ['https://*.ngrok.io.'],
      });
      expect(badTrailingDot.ok).toBe(false);

      const goodTailnet = await callRpc(daemon.url, daemon.token, 'settings.set', {
        key: 'remote.allowedOrigins',
        value: ['https://*.my-tailnet.ts.net'],
      });
      expect(goodTailnet.ok).toBe(true);
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('[A8-R12-5] static WebUI asset serving gates GET/HEAD, returns 400 on NUL bytes, and returns 403 on lexical or realpath traversal escapes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-mk-a8r12-5-'));
    const dataDir = join(dir, 'data');
    const webDir = join(dir, 'web');
    const outsideDir = join(dir, 'outside');
    mkdirSync(webDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(webDir, 'index.html'), '<!doctype html><html><body>WEBUI_SHELL</body></html>');
    writeFileSync(join(webDir, 'app.js'), 'console.log("ok");');
    writeFileSync(join(outsideDir, 'secret.txt'), 'TOP_SECRET_OUTSIDE');
    symlinkSync(join(outsideDir, 'secret.txt'), join(webDir, 'escape-file.txt'));
    symlinkSync(outsideDir, join(webDir, 'escape-dir'));
    symlinkSync(join(outsideDir, 'missing.txt'), join(webDir, 'dangling-escape'));
    symlinkSync(join(webDir, 'loop-b'), join(webDir, 'loop-a'));
    symlinkSync(join(webDir, 'loop-a'), join(webDir, 'loop-b'));

    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      webDistDir: webDir,
      writeDiscoveryFile: false,
    });
    try {
      // GET & HEAD succeed, and CSP header contains ZERO invalid IPv6 bracket tokens (`[::1]`)
      const getRoot = await fetch(`${daemon.url}/`);
      expect(getRoot.status).toBe(200);
      const csp = getRoot.headers.get('content-security-policy') ?? '';
      expect(csp).toContain("default-src 'self'");
      expect(csp).toContain("connect-src 'self'");
      expect(csp).not.toContain('[::1]');
      expect(await getRoot.text()).toContain('WEBUI_SHELL');

      const headApp = await fetch(`${daemon.url}/app.js`, { method: 'HEAD' });
      expect(headApp.status).toBe(200);
      expect(await headApp.text()).toBe('');

      const getSpa = await fetch(`${daemon.url}/sessions/abc-123`);
      expect(getSpa.status).toBe(200);
      expect(await getSpa.text()).toContain('WEBUI_SHELL');

      // Non-GET/HEAD returns 405 Method Not Allowed (never 200 index.html)
      for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
        const res = await fetch(`${daemon.url}/`, { method });
        expect(res.status).toBe(405);
        expect(res.headers.get('allow')).toContain('GET');
        expect(res.headers.get('allow')).toContain('HEAD');
      }

      // NUL byte returns 400 Bad Request
      for (const badPath of ['/%00', '/app%00.js', '/sub/%00/index.html']) {
        const res = await fetch(`${daemon.url}${badPath}`);
        expect(res.status).toBe(400);
      }

      // Lexical traversal escapes via fetch (..%2f) and raw HTTP (/%2e%2e/, /../) MUST return 403 Forbidden (never 200 index.html)
      for (const trav of ['/..%2foutside/secret.txt', '/sub/..%2f..%2foutside/secret.txt', '/%2e%2e%2foutside/secret.txt']) {
        const res = await fetch(`${daemon.url}${trav}`);
        expect(res.status, `fetch ${trav}`).toBe(403);
      }
      const sendRawHttpStatus = (rawPath: string): Promise<number> =>
        new Promise((resolve, reject) => {
          const sock = createConnection({ host: '127.0.0.1', port: daemon.port }, () => {
            sock.write(`GET ${rawPath} HTTP/1.1\r\nHost: 127.0.0.1:${daemon.port}\r\nConnection: close\r\n\r\n`);
          });
          let buf = '';
          sock.on('data', (chunk) => { buf += chunk.toString('utf8'); });
          sock.on('error', reject);
          sock.on('end', () => {
            const m = /^HTTP\/1\.[01]\s+(\d{3})/.exec(buf);
            resolve(m ? Number(m[1]) : 0);
          });
        });
      for (const rawTrav of ['/..%2foutside/secret.txt', '/%2e%2e%2foutside/secret.txt', '/sub/..%2f..%2foutside/secret.txt']) {
        expect(await sendRawHttpStatus(rawTrav), `raw HTTP ${rawTrav}`).toBe(403);
      }

      // Realpath symlink escapes (existing target, subdir target, non-existent target under symlink dir, dangling symlink) return 403
      for (const sym of ['/escape-file.txt', '/escape-dir/secret.txt', '/escape-dir/does-not-exist', '/dangling-escape', '/loop-a']) {
        const res = await fetch(`${daemon.url}${sym}`);
        expect(res.status, `symlink ${sym}`).toBe(403);
      }

      // Overlong path component triggering ENAMETOOLONG MUST return 400 Bad Request (never 500)
      const overlongRes = await fetch(`${daemon.url}/${'a'.repeat(300)}`);
      expect(overlongRes.status).toBe(400);
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('[A8-R12-6] disabling mod-peer-links does not evict mod-remote-access sessions/WS/SSE and vice versa', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-mk-a8r12-6-'));
    const dataDir = join(dir, 'data');
    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
    });
    try {
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-remote-access', enabled: true })).ok).toBe(true);
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-peer-links', enabled: true })).ok).toBe(true);

      // Pair a remote device -> gvdev_ token
      const pairStart = await callRpc<{ code: string }>(daemon.url, daemon.token, 'remote.createPairingCode', {
        scopes: ['session:read', 'session:write'],
      });
      expect(pairStart.ok).toBe(true);
      const redeemRes = await fetch(`${daemon.url}/api/pair/redeem`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: pairStart.result!.code, deviceName: 'Phone', principalId: 'phone-1' }),
      });
      expect(redeemRes.status).toBe(200);
      const redeemed = (await redeemRes.json()) as { bearerToken?: string };
      const deviceToken = redeemed.bearerToken ?? '';
      expect(deviceToken.startsWith('gvdev_')).toBe(true);

      // Create a peer link -> gvpeer_ token
      const peerCreate = await callRpc<{ bearerToken: string }>(daemon.url, daemon.token, 'peers.createLink', {
        label: 'Teammate',
        url: 'https://peer.example.test',
        linkOrigin: 'https://peer.example.test',
        requestedCeiling: 'plan',
      });
      expect(peerCreate.ok).toBe(true);
      const peerToken = peerCreate.result!.bearerToken;
      expect(peerToken.startsWith('gvpeer_')).toBe(true);

      // Mint browser session cookies for BOTH
      const devCookieRes = await fetch(`${daemon.url}/api/browser-session`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${deviceToken}` },
      });
      expect(devCookieRes.status).toBe(200);
      const devCookie = extractSessionCookie(devCookieRes);

      const peerCookieRes = await fetch(`${daemon.url}/api/browser-session`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${peerToken}` },
      });
      expect(peerCookieRes.status).toBe(200);
      const peerCookie = extractSessionCookie(peerCookieRes);

      // Open WS connections for BOTH (using raw Bearer so auth kind is verified independently of cookies too)
      const devWs = await openAuthenticatedWs(daemon.wsUrl, { Authorization: `Bearer ${deviceToken}`, Origin: daemon.url });
      const peerWs = await openAuthenticatedWs(daemon.wsUrl, { Authorization: `Bearer ${peerToken}`, Origin: daemon.url });
      let devWsClosed = false;
      devWs.addEventListener('close', () => { devWsClosed = true; }, { once: true });
      const peerWsClosedPromise = new Promise<void>((resolve) => {
        peerWs.addEventListener('close', () => resolve(), { once: true });
      });

      // Open SSE streams for BOTH
      const devSseAc = new AbortController();
      const devSseRes = await fetch(`${daemon.url}/api/events`, {
        headers: { Authorization: `Bearer ${deviceToken}` },
        signal: devSseAc.signal,
      });
      expect(devSseRes.status).toBe(200);
      const devSseReader = devSseRes.body!.getReader();
      // Read initial snapshot chunk so stream is established
      expect((await devSseReader.read()).done).toBe(false);

      const peerSseRes = await fetch(`${daemon.url}/api/events`, {
        headers: { Authorization: `Bearer ${peerToken}` },
      });
      expect(peerSseRes.status).toBe(200);
      const peerSseReader = peerSseRes.body!.getReader();
      expect((await peerSseReader.read()).done).toBe(false);
      const peerSseDrained = (async () => {
        while (!(await peerSseReader.read()).done) { /* drain until server closes */ }
      })();

      // Phase 1: Disable mod-peer-links -> peer cookie, WS, SSE MUST close; device cookie, WS, SSE MUST stay alive!
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-peer-links', enabled: false })).ok).toBe(true);
      await peerWsClosedPromise;
      await peerSseDrained;

      // Peer cookie MUST now be 401
      const peerCookieCheck = await fetch(`${daemon.url}/api/rpc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: peerCookie, Origin: daemon.url },
        body: JSON.stringify({ method: 'shell.snapshot', params: {} }),
      });
      expect(peerCookieCheck.status).toBe(401);

      // Paired device cookie MUST STILL work!
      const devCookieCheck = await fetch(`${daemon.url}/api/rpc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: devCookie, Origin: daemon.url },
        body: JSON.stringify({ method: 'shell.snapshot', params: {} }),
      });
      expect(devCookieCheck.status).toBe(200);
      expect(devWsClosed).toBe(false);
      expect(devWs.readyState).toBe(WebSocket.OPEN);

      // Phase 2: Re-enable mod-peer-links, open fresh peer cookie/WS/SSE, then disable mod-remote-access!
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-peer-links', enabled: true })).ok).toBe(true);
      const peerCreate2 = await callRpc<{ bearerToken: string }>(daemon.url, daemon.token, 'peers.createLink', {
        label: 'Teammate2',
        url: 'https://peer2.example.test',
        linkOrigin: 'https://peer2.example.test',
        requestedCeiling: 'plan',
      });
      expect(peerCreate2.ok).toBe(true);
      const peerToken2 = peerCreate2.result!.bearerToken;
      const peerCookieRes2 = await fetch(`${daemon.url}/api/browser-session`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${peerToken2}` },
      });
      const peerCookie2 = extractSessionCookie(peerCookieRes2);
      const peerWs2 = await openAuthenticatedWs(daemon.wsUrl, { Authorization: `Bearer ${peerToken2}`, Origin: daemon.url });
      let peerWs2Closed = false;
      peerWs2.addEventListener('close', () => { peerWs2Closed = true; }, { once: true });

      const devWsClosedPromise = new Promise<void>((resolve) => {
        devWs.addEventListener('close', () => resolve(), { once: true });
      });
      const devSseDrained = (async () => {
        while (!(await devSseReader.read()).done) { /* drain until server closes */ }
      })();

      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-remote-access', enabled: false })).ok).toBe(true);
      await devWsClosedPromise;
      await devSseDrained;

      // Paired device cookie MUST now be 401
      const devCookieAfter = await fetch(`${daemon.url}/api/rpc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: devCookie, Origin: daemon.url },
        body: JSON.stringify({ method: 'shell.snapshot', params: {} }),
      });
      expect(devCookieAfter.status).toBe(401);

      // Peer link cookie + WS MUST STILL be alive!
      const peerCookie2Check = await fetch(`${daemon.url}/api/rpc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: peerCookie2, Origin: daemon.url },
        body: JSON.stringify({ method: 'shell.snapshot', params: {} }),
      });
      expect(peerCookie2Check.status).toBe(200);
      expect(peerWs2Closed).toBe(false);
      expect(peerWs2.readyState).toBe(WebSocket.OPEN);

      peerWs2.close();
      devSseAc.abort();
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('[MJ-S4-1] step-up evaluation during daemon shutdown returns 503 Service Unavailable across all relayed HTTP routes instead of 428 or uncaught DB errors', async () => {
    const routes: Array<{ readonly name: string; readonly makeReq: (url: string, token: string) => Request }> = [
      {
        name: '/api/ws-ticket',
        makeReq: (url, token) => new Request(`${url}/api/ws-ticket`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, [RELAY_VIA_HEADER]: '1' },
        }),
      },
      {
        name: '/api/browser-session',
        makeReq: (url, token) => new Request(`${url}/api/browser-session`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, [RELAY_VIA_HEADER]: '1' },
        }),
      },
      {
        name: '/api/mcp',
        makeReq: (url, token) => new Request(`${url}/api/mcp`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            [RELAY_VIA_HEADER]: '1',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
        }),
      },
      {
        name: '/api/rpc',
        makeReq: (url, token) => new Request(`${url}/api/rpc`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            [RELAY_VIA_HEADER]: '1',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ method: 'settings.set', params: { key: 'ui.theme', value: 'dark' } }),
        }),
      },
    ];

    for (const route of routes) {
      const dir = mkdtempSync(join(tmpdir(), 'gv-mk-mjs4-1-'));
      const dataDir = join(dir, 'data');
      const daemon = await startDaemon({
        host: '127.0.0.1',
        port: 0,
        dataDir,
        dbPath: join(dataDir, 'goodvibes.db'),
        writeDiscoveryFile: false,
      });
      try {
        expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-remote-access', enabled: true })).ok).toBe(true);
        daemon.sink.setSetting('remote.requireStepUpForMutations', true);

        // Sanity check: while running, relayed mutation without assertion returns 428 STEP_UP_REQUIRED
        const liveRes = await daemon.dispatchHttp(route.makeReq(daemon.url, daemon.token));
        expect(liveRes.status).toBe(428);

        // Trigger daemon.stop() right as the async step-up evaluation starts (mid-flight shutdown race)
        const pendingRes = daemon.dispatchHttp(route.makeReq(daemon.url, daemon.token));
        const stopping = daemon.stop();
        const raceRes = await pendingRes;
        await stopping;
        expect(raceRes.status, `route ${route.name} must return 503 on mid-step-up shutdown, not ${raceRes.status}`).toBe(503);
      } finally {
        await daemon.stop();
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  test('[Model-Free Autonomy Fallback] autonomy.get reports truthful effectiveLevel=low + fallbackReason when no decision model is configured, and medium/high turns fall back cleanly to HITL owner approval without stalling or failing open', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-mk-autonomy-'));
    const dataDir = join(dir, 'data');
    const wsDir = join(dir, 'ws');
    mkdirSync(wsDir, { recursive: true });

    let approvalResults: Array<{ readonly approved: boolean; readonly reason?: string | undefined }> = [];
    const gatingStubDriver: AgentDriver = {
      id: 'native',
      displayName: 'Autonomy Fallback Stub',
      capabilities: { streaming: true, tools: true, steer: false, rollback: false, usageProbe: false },
      async probeStatus() {
        return {
          id: 'native',
          displayName: this.displayName,
          installed: true,
          authenticated: true,
          models: ['stub-model'],
          capabilities: this.capabilities,
        };
      },
      async startSession(opts) {
        return {
          driverId: 'native',
          sessionId: opts.sessionId,
          async sendTurn(_prompt, hooks) {
            const dec = await hooks.onApprovalDetailed?.({
              callId: `call_${Date.now()}`,
              toolName: 'write',
              riskClass: 'write',
              summary: 'Write hello.txt in workspace',
              targetPaths: [join(wsDir, 'hello.txt')],
            });
            approvalResults.push({ approved: Boolean(dec?.approved), reason: dec?.reason });
            return { content: dec?.approved ? 'WRITE_APPROVED' : 'WRITE_DENIED', cancelled: false };
          },
          async interrupt() {},
          async stop() {},
        };
      },
    };

    const prevApiKey = process.env['GOODVIBES_DECISION_API_KEY'];
    const prevTypesafeKey = process.env['TYPESAFE_API_KEY'];
    const prevTypesafeUrl = process.env['TYPESAFE_BASE_URL'];
    delete process.env['GOODVIBES_DECISION_API_KEY'];
    delete process.env['TYPESAFE_API_KEY'];
    delete process.env['TYPESAFE_BASE_URL'];

    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      customDrivers: [gatingStubDriver],
    });
    try {
      type AutonomyGetResult = {
        readonly level: string;
        readonly configuredLevel: string;
        readonly effectiveLevel: string;
        readonly decisionModelAvailable: boolean;
        readonly fallbackActive: boolean;
        readonly fallbackReason?: string | undefined;
      };

      // Default (medium) without decision model -> effectiveLevel=low, fallbackActive=true, clear fallbackReason
      const medGet = await callRpc<AutonomyGetResult>(daemon.url, daemon.token, 'autonomy.get', {});
      expect(medGet.ok).toBe(true);
      expect(medGet.result?.level).toBe('medium');
      expect(medGet.result?.configuredLevel).toBe('medium');
      expect(medGet.result?.effectiveLevel).toBe('low');
      expect(medGet.result?.decisionModelAvailable).toBe(false);
      expect(medGet.result?.fallbackActive).toBe(true);
      expect(medGet.result?.fallbackReason).toMatch(/No decision model configured/i);

      // high without decision model -> effectiveLevel=low, fallbackActive=true
      await callRpc(daemon.url, daemon.token, 'autonomy.set', { level: 'high' });
      const highGet = await callRpc<AutonomyGetResult>(daemon.url, daemon.token, 'autonomy.get', {});
      expect(highGet.result?.configuredLevel).toBe('high');
      expect(highGet.result?.effectiveLevel).toBe('low');
      expect(highGet.result?.decisionModelAvailable).toBe(false);
      expect(highGet.result?.fallbackActive).toBe(true);
      expect(highGet.result?.fallbackReason).toMatch(/low \/ HITL/i);

      // low / off / max / yolo do NOT require a decision model -> fallbackActive=false
      for (const lvl of ['off', 'low', 'max', 'yolo'] as const) {
        await callRpc(daemon.url, daemon.token, 'autonomy.set', { level: lvl });
        const g = await callRpc<AutonomyGetResult>(daemon.url, daemon.token, 'autonomy.get', {});
        expect(g.result?.configuredLevel).toBe(lvl);
        expect(g.result?.effectiveLevel).toBe(lvl);
        expect(g.result?.fallbackActive).toBe(false);
        expect(g.result?.fallbackReason).toBeUndefined();
      }

      const proj = daemon.engine.upsertProject({ name: 'AutonomyProj', path: wsDir });
      const sess = daemon.engine.createSession({ projectId: proj.id, title: 'FallbackTurn', model: 'stub-model' });

      // Verify interactive turn under BOTH `medium` and `high` without a decision model prompts owner HITL (never fails open, never stalls)
      for (const lvl of ['medium', 'high'] as const) {
        approvalResults = [];
        await callRpc(daemon.url, daemon.token, 'autonomy.set', { level: lvl });
        let approvalPrompted = false;
        const unsub = daemon.sink.subscribe((env) => {
          if (env.event.type === 'approval.requested' && env.sessionId === sess.id) {
            approvalPrompted = true;
            // Owner denies -> proves it did NOT fail open and settles cleanly!
            daemon.engine.resolveApproval(env.event.approval.id, false, { scope: 'once' });
          }
        });
        const done = waitForEvent(daemon.sink, (e) => e.event.type === 'turn.completed' && e.sessionId === sess.id);
        daemon.engine.sendMessage(sess.id, `test ${lvl}`);
        await done;
        unsub();
        expect(approvalPrompted).toBe(true);
        expect(approvalResults[0]?.approved).toBe(false);
      }

      // Now configure a local decision endpoint whose judge immediately rejects (HTTP 500) ->
      // autonomy.get reports decisionModelAvailable=true, fallbackActive=false, AND interactive `high` turn
      // STILL gracefully falls back to HITL owner approval when judge fails!
      const failingJudgeServer = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch() {
          return new Response('Internal Error', { status: 500 });
        },
      });
      try {
        await callRpc(daemon.url, daemon.token, 'settings.set', {
          key: 'decision.baseUrl',
          value: `http://127.0.0.1:${failingJudgeServer.port}`,
        });
        await callRpc(daemon.url, daemon.token, 'autonomy.set', { level: 'high' });
        const withModelGet = await callRpc<AutonomyGetResult>(daemon.url, daemon.token, 'autonomy.get', {});
        expect(withModelGet.result?.decisionModelAvailable).toBe(true);
        expect(withModelGet.result?.effectiveLevel).toBe('high');
        expect(withModelGet.result?.fallbackActive).toBe(false);
        expect(withModelGet.result?.fallbackReason).toBeUndefined();

        approvalResults = [];
        let promptedOnJudgeFailure = false;
        const unsub = daemon.sink.subscribe((env) => {
          if (env.event.type === 'approval.requested' && env.sessionId === sess.id) {
            promptedOnJudgeFailure = true;
            daemon.engine.resolveApproval(env.event.approval.id, true, { scope: 'once' });
          }
        });
        const done = waitForEvent(daemon.sink, (e) => e.event.type === 'turn.completed' && e.sessionId === sess.id);
        daemon.engine.sendMessage(sess.id, 'test throwing judge');
        await done;
        unsub();
        expect(promptedOnJudgeFailure).toBe(true);
        expect(approvalResults[0]?.approved).toBe(true);
      } finally {
        failingJudgeServer.stop(true);
      }
    } finally {
      await daemon.stop();
      if (prevApiKey !== undefined) process.env['GOODVIBES_DECISION_API_KEY'] = prevApiKey;
      if (prevTypesafeKey !== undefined) process.env['TYPESAFE_API_KEY'] = prevTypesafeKey;
      if (prevTypesafeUrl !== undefined) process.env['TYPESAFE_BASE_URL'] = prevTypesafeUrl;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
