import { createHash } from 'node:crypto';
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import type { AgentDriver } from '@goodvibes/driver-core';
import { DaemonAutoUpdater, defaultReleaseAssetName } from './auto-updater.ts';
import { startDaemon } from './server.ts';

async function callRpc<T = unknown>(
  url: string,
  token: string,
  method: string,
  params?: unknown,
  cookie?: string,
  origin?: string,
): Promise<{ readonly ok: boolean; readonly status: number; readonly result?: T; readonly message?: string; readonly code?: string }> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (cookie) {
    headers['Cookie'] = cookie;
    headers['Origin'] = origin ?? url;
  } else {
    headers['Authorization'] = `Bearer ${token}`;
  }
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

async function openWsWithTicket(wsUrl: string, ticket: string, origin: string): Promise<WebSocket> {
  const ws = new (WebSocket as unknown as new (url: string, opts?: { protocols?: string[]; headers?: Record<string, string> }) => WebSocket)(
    wsUrl,
    {
      protocols: ['goodvibes-v4', `gv-ticket.${ticket}`],
      headers: { Origin: origin },
    },
  );
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener('open', () => resolve(), { once: true });
    ws.addEventListener('error', () => reject(new Error('WS upgrade with ticket failed')), { once: true });
  });
  return ws;
}

describe('regressions', () => {
  test('turnExecutor rethrows sendTurn errors for outbox retry/backoff (preserving delegatedChildSessions), DLQ, and abort settlement', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r9-outbox-'));
    const wsDir = join(dir, 'ws');
    mkdirSync(wsDir, { recursive: true });

    const attemptsByPrompt = new Map<string, number>();
    let delegatedRetryFleetStatus: string | undefined;
    let delegatedRetryApprovalReason: string | undefined;
    let cancelEntered!: () => void;
    const cancelEnteredPromise = new Promise<void>((r) => { cancelEntered = r; });

    let daemonRef: Awaited<ReturnType<typeof startDaemon>> | undefined;

    const stubDriver: AgentDriver = {
      id: 'native',
      displayName: 'R9 Stub Native',
      capabilities: { streaming: true, tools: true, steer: false, rollback: false, usageProbe: false },
      async probeStatus() {
        return {
          id: 'native',
          displayName: 'R9 Stub Native',
          installed: true,
          authenticated: true,
          models: ['openai/gpt-5'],
          capabilities: this.capabilities,
        };
      },
      async startSession(opts) {
        return {
          driverId: 'native',
          sessionId: opts.sessionId,
          async sendTurn(prompt, callbacks, signal) {
            const count = (attemptsByPrompt.get(prompt) ?? 0) + 1;
            attemptsByPrompt.set(prompt, count);

            if (prompt.includes('TRANSIENT_DELEGATED')) {
              if (count === 1) {
                const err = Object.assign(new Error('temporary upstream reset'), {
                  retryable: true,
                  code: 'ECONNRESET',
                });
                throw err;
              }
              // On retry attempt 2, delegatedChildSessions MUST still be intact:
              // 1) Fleet node `sub_<sessionId>` is still `running` (not finished prematurely in attempt 1 finally)
              // 2) `onApprovalDetailed` emits a real interactive owner approval prompt on the child session
              delegatedRetryFleetStatus = daemonRef?.sink
                .listFleetNodes()
                .find((n) => n.id === `sub_${opts.sessionId}`)?.status;
              const approval = await callbacks.onApprovalDetailed?.({
                callId: 'r9-call-1',
                toolName: 'bash',
                riskClass: 'exec',
                summary: 'run echo',
                command: 'echo hi',
              });
              delegatedRetryApprovalReason = approval?.reason;
              return { content: 'delegated-recovered-on-attempt-2', cancelled: false };
            }

            if (prompt.includes('PERMANENT_ERROR')) {
              throw new Error('non-retryable provider rejection');
            }

            if (prompt.includes('ABORT_ME')) {
              cancelEntered();
              return await new Promise<never>((_resolve, reject) => {
                const onAbort = (): void => {
                  const abortErr = new Error('Turn aborted by caller');
                  abortErr.name = 'AbortError';
                  reject(abortErr);
                };
                if (signal?.aborted) {
                  onAbort();
                  return;
                }
                signal?.addEventListener('abort', onAbort, { once: true });
              });
            }

            return { content: 'ok', cancelled: false };
          },
          async interrupt() {},
          async stop() {},
        };
      },
    };

    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir: join(dir, 'data'),
      dbPath: join(dir, 'data', 'goodvibes.db'),
      writeDiscoveryFile: false,
      customDrivers: [stubDriver],
    });
    daemonRef = daemon;
    daemon.engine['outboxRetryBaseMs'] = 20;

    try {
      // Ensure ask mode so exec tool calls require approval (proving autonomous delegation path vs interactive block)
      expect((await callRpc(daemon.url, daemon.token, 'permissions.setMode', { mode: 'ask' })).ok).toBe(true);
      const projRes = await callRpc<{ id: string }>(daemon.url, daemon.token, 'project.upsert', {
        name: 'R9 WS',
        path: wsDir,
      });
      expect(projRes.ok).toBe(true);
      const projectId = projRes.result!.id;

      // --- 1A: Delegated session with transient retryable sendTurn() error retries & succeeds on attempt 2 ---
      const parentSessRes = await callRpc<{ id: string }>(daemon.url, daemon.token, 'session.create', {
        projectId,
        title: 'Parent Session',
      });
      expect(parentSessRes.ok).toBe(true);

      let resolveDelegatedDone!: (ev: { readonly type: string; readonly content?: string }) => void;
      const delegatedDonePromise = new Promise<{ readonly type: string; readonly content?: string }>((r) => {
        resolveDelegatedDone = r;
      });
      let delegatedApprovalsRequested = 0;
      const unsubDelegated = daemon.sink.subscribe((env) => {
        // The child can ask before the answer with its id has arrived here.
        if (env.sessionId && env.sessionId !== parentSessRes.result!.id) {
          if (env.event.type === 'approval.requested') {
            delegatedApprovalsRequested += 1;
            daemon.engine.resolveApproval(env.event.approval.id, true);
          } else if (env.event.type === 'turn.completed') {
            resolveDelegatedDone({ type: 'turn.completed', content: env.event.content });
          } else if (env.event.type === 'turn.failed' || env.event.type === 'turn.cancelled') {
            resolveDelegatedDone({ type: env.event.type });
          }
        }
      });

      try {
        const spawnRes = await callRpc<{ sessionId: string }>(daemon.url, daemon.token, 'delegate.spawn', {
          parentSessionId: parentSessRes.result!.id,
          projectId,
          title: 'Retrying Child',
          prompt: 'TRANSIENT_DELEGATED',
        });
        expect(spawnRes.ok).toBe(true);
        const childSessionId = spawnRes.result!.sessionId;

        const delegatedOutcome = await delegatedDonePromise;
        expect(delegatedOutcome).toEqual({
          type: 'turn.completed',
          content: 'delegated-recovered-on-attempt-2',
        });
        expect(attemptsByPrompt.get('TRANSIENT_DELEGATED')).toBe(2);
        // Delegated child remained tracked as running on retry attempt 2 and prompted owner interactively
        expect(delegatedRetryFleetStatus).toBe('running');
        expect(delegatedRetryApprovalReason ?? '').toMatch(/Approved by owner/i);
        expect(delegatedApprovalsRequested).toBe(1);
        // Once settled via turn.completed, unsubRuntimeEvents finished the subagent fleet node
        expect(
          daemon.sink.listFleetNodes().find((n) => n.id === `sub_${childSessionId}`)?.status,
        ).toBe('done');
      } finally {
        unsubDelegated();
      }

      // --- 1B: Non-retryable sendTurn() error lands in daemon.outbox.deadLetters and settles as turn.failed ---
      const failSessRes = await callRpc<{ id: string }>(daemon.url, daemon.token, 'session.create', {
        projectId,
        title: 'Permanent Failure Session',
      });
      expect(failSessRes.ok).toBe(true);
      const failSessionId = failSessRes.result!.id;

      let resolvePermanentFail!: (errMsg: string) => void;
      const permanentFailPromise = new Promise<string>((r) => { resolvePermanentFail = r; });
      const unsubFail = daemon.sink.subscribe((env) => {
        if (env.sessionId === failSessionId && env.event.type === 'turn.failed') {
          resolvePermanentFail(env.event.error);
        }
      });
      try {
        const sendFail = await callRpc<{ turnId: string }>(daemon.url, daemon.token, 'turn.send', {
          sessionId: failSessionId,
          content: 'PERMANENT_ERROR',
        });
        expect(sendFail.ok).toBe(true);
        const errMsg = await permanentFailPromise;
        expect(errMsg).toContain('non-retryable provider rejection');
        expect(attemptsByPrompt.get('PERMANENT_ERROR')).toBe(1);

        const dlqRes = await callRpc<{ rows: ReadonlyArray<{ lastError?: string; deadLetteredAt?: number }> }>(
          daemon.url,
          daemon.token,
          'daemon.outbox.deadLetters',
        );
        expect(dlqRes.ok).toBe(true);
        expect(
          dlqRes.result!.rows.some(
            (r) => typeof r.deadLetteredAt === 'number' && (r.lastError ?? '').includes('non-retryable provider rejection'),
          ),
        ).toBe(true);
      } finally {
        unsubFail();
      }

      // --- 1C: AbortError thrown during turn.cancel settles as turn.cancelled (NOT turn.failed) and NOT dead-lettered ---
      const abortSessRes = await callRpc<{ id: string }>(daemon.url, daemon.token, 'session.create', {
        projectId,
        title: 'Abortable Session',
      });
      expect(abortSessRes.ok).toBe(true);
      const abortSessionId = abortSessRes.result!.id;

      const observedAbortTerminalEvents: string[] = [];
      let resolveAbortSettled!: (evType: string) => void;
      const abortSettledPromise = new Promise<string>((r) => { resolveAbortSettled = r; });
      const unsubAbort = daemon.sink.subscribe((env) => {
        if (
          env.sessionId === abortSessionId
          && (env.event.type === 'turn.cancelled' || env.event.type === 'turn.failed' || env.event.type === 'turn.completed')
        ) {
          observedAbortTerminalEvents.push(env.event.type);
          resolveAbortSettled(env.event.type);
        }
      });
      try {
        const sendAbort = await callRpc<{ turnId: string }>(daemon.url, daemon.token, 'turn.send', {
          sessionId: abortSessionId,
          content: 'ABORT_ME',
        });
        expect(sendAbort.ok).toBe(true);
        await cancelEnteredPromise;

        const cancelRes = await callRpc(daemon.url, daemon.token, 'turn.cancel', {
          sessionId: abortSessionId,
        });
        expect(cancelRes.ok).toBe(true);

        const terminalType = await abortSettledPromise;
        expect(terminalType).toBe('turn.cancelled');
        expect(observedAbortTerminalEvents).toEqual(['turn.cancelled']);

        const dlqAfterAbort = await callRpc<{ rows: ReadonlyArray<{ lastError?: string }> }>(
          daemon.url,
          daemon.token,
          'daemon.outbox.deadLetters',
        );
        expect(dlqAfterAbort.ok).toBe(true);
        expect(
          dlqAfterAbort.result!.rows.some((r) => (r.lastError ?? '').includes('Turn aborted by caller')),
        ).toBe(false);
      } finally {
        unsubAbort();
      }
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('autoUpdater.checkNow() defers while a turn is in outbox retry backoff (and when pending outbox rows exist)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r9-idle-'));
    const wsDir = join(dir, 'ws');
    mkdirSync(wsDir, { recursive: true });

    const binaryPath = join(dir, 'goodvibes-bin');
    const originalBinaryContent = 'old-daemon-binary-v4';
    writeFileSync(binaryPath, originalBinaryContent, 'utf8');

    const newBinaryBytes = Buffer.from('new-daemon-binary-v9.9.9', 'utf8');
    const newBinarySha = createHash('sha256').update(newBinaryBytes).digest('hex');
    const assetName = `goodvibes-${process.platform}-${process.arch}`;

    let stopGracefullyCalled = false;
    let restartRequested = false;

    const retryDriver: AgentDriver = {
      id: 'native',
      displayName: 'R9 Retry Stub',
      capabilities: { streaming: true, tools: false, steer: false, rollback: false, usageProbe: false },
      async probeStatus() {
        return {
          id: 'native',
          displayName: 'R9 Retry Stub',
          installed: true,
          authenticated: true,
          models: ['openai/gpt-5'],
          capabilities: this.capabilities,
        };
      },
      async startSession(opts) {
        return {
          driverId: 'native',
          sessionId: opts.sessionId,
          async sendTurn() {
            throw Object.assign(new Error('transient backoff trigger'), {
              retryable: true,
              code: 'ETIMEDOUT',
            });
          },
          async interrupt() {},
          async stop() {},
        };
      },
    };

    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir: join(dir, 'data'),
      dbPath: join(dir, 'data', 'goodvibes.db'),
      writeDiscoveryFile: false,
      customDrivers: [retryDriver],
      autoUpdate: {
        enabled: true,
        binaryPath,
        assetName,
        releasesLatestUrl: 'https://updates.example.test/latest.json',
        dnsLookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
        fetchImpl: async (input) => {
          const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          if (urlStr.endsWith('/latest.json')) {
            return new Response(
              JSON.stringify({
                version: '9.9.9',
                assetUrl: `https://updates.example.test/${assetName}`,
                sha256: newBinarySha,
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }
          return new Response(newBinaryBytes, { status: 200 });
        },
        stopGracefully: async () => {
          stopGracefullyCalled = true;
        },
        requestRestart: async () => {
          restartRequested = true;
          return { ok: true };
        },
      },
    });
    // Long backoff so the turn deterministically sits in pending outbox backoff while we invoke checkNow()
    daemon.engine['outboxRetryBaseMs'] = 60_000;

    try {
      const projRes = await callRpc<{ id: string }>(daemon.url, daemon.token, 'project.upsert', {
        name: 'Idle WS',
        path: wsDir,
      });
      expect(projRes.ok).toBe(true);
      const sessRes = await callRpc<{ id: string }>(daemon.url, daemon.token, 'session.create', {
        projectId: projRes.result!.id,
        title: 'Retrying Turn Session',
      });
      expect(sessRes.ok).toBe(true);
      const sessionId = sessRes.result!.id;

      // resetAssistantMessageForRetry emits a second `turn.started` event right after scheduling outbox backoff
      let turnStartedCount = 0;
      let resolveEnteredBackoff!: () => void;
      const enteredBackoffPromise = new Promise<void>((r) => { resolveEnteredBackoff = r; });
      const unsub = daemon.sink.subscribe((env) => {
        if (env.sessionId === sessionId && env.event.type === 'turn.started') {
          turnStartedCount += 1;
          if (turnStartedCount >= 2) {
            resolveEnteredBackoff();
          }
        }
      });

      try {
        const sent = await callRpc(daemon.url, daemon.token, 'turn.send', {
          sessionId,
          content: 'trigger transient backoff',
        });
        expect(sent.ok).toBe(true);
        await enteredBackoffPromise;
      } finally {
        unsub();
      }

      // Let runEffectRow's finally microtask clear activeEffects so we test the exact window where
      // activeTurnCount === 0 && activeEffects === 0 && session.status === 'running' && getNextOutboxDelayMs() !== null
      await Promise.resolve();
      await Promise.resolve();

      expect(daemon.engine.getOutboxWorkerStats().activeEffects).toBe(0);
      expect(daemon.sink.getSession(sessionId)?.status).toBe('running');
      expect(daemon.sink.getNextOutboxDelayMs()).not.toBeNull();

      const deferredDuringBackoff = await daemon.autoUpdater.checkNow();
      expect(deferredDuringBackoff.status).toBe('deferred-busy');
      if (deferredDuringBackoff.status === 'deferred-busy') {
        expect(deferredDuringBackoff.version).toBe('9.9.9');
        expect(deferredDuringBackoff.activeWork).toContain(`session:${sessionId}`);
      }
      expect(stopGracefullyCalled).toBe(false);
      expect(restartRequested).toBe(false);
      expect(readFileSync(binaryPath, 'utf8')).toBe(originalBinaryContent);

      // Also verify `outbox:pending` fallback when no sessions are running but a pending outbox row exists
      expect((await callRpc(daemon.url, daemon.token, 'turn.cancel', { sessionId })).ok).toBe(true);
      expect(daemon.sink.getSession(sessionId)?.status).toBe('idle');
      daemon.sink.db
        .query(
          "INSERT INTO outbox (event_seq, kind, payload_json, status, attempts, max_attempts, next_attempt_at, created_at) VALUES (0, 'effect.turn', '{}', 'pending', 1, 3, ?, ?)",
        )
        .run(Date.now() + 60_000, Date.now());
      expect(daemon.sink.getNextOutboxDelayMs()).not.toBeNull();

      const deferredOnPendingOutbox = await daemon.autoUpdater.checkNow();
      expect(deferredOnPendingOutbox).toEqual({
        status: 'deferred-busy',
        version: '9.9.9',
        activeWork: ['outbox:pending'],
      });
      expect(stopGracefullyCalled).toBe(false);
      expect(restartRequested).toBe(false);
      expect(readFileSync(binaryPath, 'utf8')).toBe(originalBinaryContent);
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('signing out ends the cookies a browser had before and the pairing of its device, but no other device', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-sign-out-'));
    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir: join(dir, 'data'),
      dbPath: join(dir, 'data', 'goodvibes.db'),
      writeDiscoveryFile: false,
    });
    const post = (path: string, headers: Record<string, string>): Promise<Response> =>
      fetch(`${daemon.url}${path}`, { method: 'POST', headers: { Origin: daemon.url, ...headers } });
    const pair = async (byToken: string): Promise<string> => {
      const offer = await callRpc<{ code: string }>(daemon.url, byToken, 'remote.createPairingCode', { scopes: ['admin'] });
      const redeemed = await fetch(`${daemon.url}/api/pair/redeem`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: offer.result!.code, deviceName: 'Phone', principalId: 'owner' }),
      });
      return ((await redeemed.json()) as { bearerToken: string }).bearerToken;
    };
    const statusWith = async ({ token = '', cookie }: { readonly token?: string; readonly cookie?: string }): Promise<number> =>
      (await callRpc(daemon.url, token, 'shell.snapshot', undefined, cookie, daemon.url)).status;

    try {
      expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: 'mod-remote-access', enabled: true })).ok).toBe(true);
      const phone = await pair(daemon.token);
      const pairedByPhone = await pair(phone);
      const other = await pair(daemon.token);
      const before = extractSessionCookie(await post('/api/browser-session', { Authorization: `Bearer ${phone}` }));
      const cookie = extractSessionCookie(await post('/api/browser-session', { Authorization: `Bearer ${phone}`, Cookie: before }));
      expect(await Promise.all([statusWith({ cookie: before }), statusWith({ cookie })])).toEqual([200, 200]);

      expect((await post('/api/logout', { Cookie: cookie })).status).toBe(200);
      expect(await Promise.all([statusWith({ cookie: before }), statusWith({ cookie }), statusWith({ token: phone })])).toEqual([401, 401, 401]);
      expect(await Promise.all([statusWith({ token: pairedByPhone }), statusWith({ token: other })])).toEqual([200, 200]);

      // The same once more, as when the answer to the first was lost
      expect((await post('/api/logout', { Cookie: cookie })).status).toBe(200);
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('browserSessions and wsTickets partition eviction per principal so peer/device floods cannot evict owner sessions or tickets', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r9-eviction-'));

    // A ticket is good for 15 seconds, and hundreds of requests can take longer. So the clock stands still.
    const now = Date.now();
    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir: join(dir, 'data'),
      dbPath: join(dir, 'data', 'goodvibes.db'),
      writeDiscoveryFile: false,
      now: () => now,
    });

    try {
      for (const modId of ['mod-remote-access', 'mod-peer-links']) {
        expect((await callRpc(daemon.url, daemon.token, 'modules.setEnabled', { moduleId: modId, enabled: true })).ok).toBe(true);
      }

      // Create a read-only peer link and a non-admin paired device
      const peerLink = await callRpc<{ bearerToken: string }>(daemon.url, daemon.token, 'peers.createLink', {
        label: 'ReadOnly Peer',
        url: 'https://peer-r9.example.test',
        linkOrigin: 'peer-r9.example.test',
        requestedCeiling: 'plan',
      });
      expect(peerLink.ok).toBe(true);
      const peerToken = peerLink.result!.bearerToken;

      const pairOffer = await callRpc<{ code: string }>(daemon.url, daemon.token, 'remote.createPairingCode', {
        scopes: ['session:read'],
      });
      expect(pairOffer.ok).toBe(true);
      const pairRedeem = await fetch(`${daemon.url}/api/pair/redeem`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: pairOffer.result!.code, deviceName: 'ReadOnly Device', principalId: 'owner' }),
      });
      expect(pairRedeem.status).toBe(200);
      const deviceToken = ((await pairRedeem.json()) as { bearerToken: string }).bearerToken;

      // 1. Issue owner browser session cookie BEFORE the flood
      const ownerCookieRes = await fetch(`${daemon.url}/api/browser-session`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${daemon.token}`, Origin: daemon.url },
      });
      expect(ownerCookieRes.status).toBe(200);
      const ownerCookie = extractSessionCookie(ownerCookieRes);
      expect(ownerCookie.startsWith('gv_session=')).toBe(true);

      // 2. Peer link floods 260 POST /api/browser-session requests (exceeding global cap 256)
      const peerCookies: string[] = [];
      for (let i = 0; i < 260; i += 1) {
        const res = await fetch(`${daemon.url}/api/browser-session`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${peerToken}`, Origin: daemon.url },
        });
        expect(res.status).toBe(200);
        peerCookies.push(extractSessionCookie(res));
      }

      // Owner cookie MUST still work (200 OK)
      const ownerRpcAfterCookieFlood = await callRpc(daemon.url, '', 'shell.snapshot', undefined, ownerCookie, daemon.url);
      expect(ownerRpcAfterCookieFlood.status).toBe(200);
      expect(ownerRpcAfterCookieFlood.ok).toBe(true);

      // Peer's oldest cookie (index 0) MUST be evicted due to per-device quota (16), while newest 16 stay valid
      const peerEvictedCookieRpc = await callRpc(daemon.url, '', 'shell.snapshot', undefined, peerCookies[0], daemon.url);
      expect(peerEvictedCookieRpc.status).toBe(401);
      const peerStillValidCookie16 = await callRpc(daemon.url, '', 'shell.snapshot', undefined, peerCookies[260 - 16], daemon.url);
      expect(peerStillValidCookie16.status).toBe(200);
      const peerEvictedBoundaryCookie = await callRpc(daemon.url, '', 'shell.snapshot', undefined, peerCookies[260 - 17], daemon.url);
      expect(peerEvictedBoundaryCookie.status).toBe(401);

      // 3. Peer link floods 520 POST /api/ws-ticket requests (exceeding global cap 512)
      const ownerTicketRes = await fetch(`${daemon.url}/api/ws-ticket`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${daemon.token}`, Origin: 'tauri://localhost' },
      });
      expect(ownerTicketRes.status).toBe(200);
      const ownerTicket = ((await ownerTicketRes.json()) as { ticket: string }).ticket;
      expect(ownerTicket.length).toBeGreaterThan(16);
      const peerTickets: string[] = [];
      for (let i = 0; i < 520; i += 1) {
        const res = await fetch(`${daemon.url}/api/ws-ticket`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${peerToken}`, Origin: 'tauri://localhost' },
        });
        expect(res.status).toBe(200);
        peerTickets.push(((await res.json()) as { ticket: string }).ticket);
      }

      // Owner WS ticket MUST still redeem cleanly
      const ownerWs = await openWsWithTicket(daemon.wsUrl, ownerTicket, 'tauri://localhost');
      ownerWs.close();

      // Peer's oldest ticket (beyond per-device quota 32) MUST be evicted (401), while its newest 32nd-from-end ticket redeems
      const evictedPeerTicketRes = await fetch(`${daemon.url}/ws`, {
        headers: {
          Origin: 'tauri://localhost',
          'Sec-WebSocket-Protocol': `goodvibes-v4, gv-ticket.${peerTickets[520 - 33]}`,
        },
      });
      expect(evictedPeerTicketRes.status).toBe(401);

      const livePeerWs = await openWsWithTicket(daemon.wsUrl, peerTickets[520 - 32]!, 'tauri://localhost');
      livePeerWs.close();

      // 4. When global cap is saturated by owner sessions/tickets, a non-owner with 0 entries gets 429 RATE_LIMITED
      //    WITHOUT evicting any owner browser session or owner WS ticket
      const ownerBulkCookies: string[] = [];
      for (let i = 0; i < 256; i += 1) {
        const res = await fetch(`${daemon.url}/api/browser-session`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${daemon.token}`, Origin: daemon.url },
        });
        expect(res.status).toBe(200);
        ownerBulkCookies.push(extractSessionCookie(res));
      }

      const deviceBlockedCookieRes = await fetch(`${daemon.url}/api/browser-session`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${deviceToken}`, Origin: daemon.url },
      });
      expect(deviceBlockedCookieRes.status).toBe(429);
      const blockedCookieBody = (await deviceBlockedCookieRes.json()) as { ok: boolean; code?: string; error?: string };
      expect(blockedCookieBody.ok).toBe(false);
      expect(blockedCookieBody.code).toBe('RATE_LIMITED');
      expect(blockedCookieBody.error).toBe('Too many active sessions');

      // Owner's oldest of the 256 cookies MUST still be alive
      const ownerOldestBulkRpc = await callRpc(daemon.url, '', 'shell.snapshot', undefined, ownerBulkCookies[0], daemon.url);
      expect(ownerOldestBulkRpc.status).toBe(200);
      expect(ownerOldestBulkRpc.ok).toBe(true);

      // Same saturation proof for wsTickets (512 owner tickets)
      const ownerBulkTickets: string[] = [];
      for (let i = 0; i < 512; i += 1) {
        const res = await fetch(`${daemon.url}/api/ws-ticket`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${daemon.token}`, Origin: 'tauri://localhost' },
        });
        expect(res.status).toBe(200);
        ownerBulkTickets.push(((await res.json()) as { ticket: string }).ticket);
      }

      const deviceBlockedTicketRes = await fetch(`${daemon.url}/api/ws-ticket`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${deviceToken}`, Origin: 'tauri://localhost' },
      });
      expect(deviceBlockedTicketRes.status).toBe(429);
      const blockedTicketBody = (await deviceBlockedTicketRes.json()) as { ok: boolean; code?: string; error?: string };
      expect(blockedTicketBody.ok).toBe(false);
      expect(blockedTicketBody.code).toBe('RATE_LIMITED');
      expect(blockedTicketBody.error).toBe('Too many active sessions');

      // Owner's oldest of the 512 tickets MUST still redeem cleanly
      const ownerOldestBulkWs = await openWsWithTicket(daemon.wsUrl, ownerBulkTickets[0]!, 'tauri://localhost');
      ownerOldestBulkWs.close();
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

interface TarEntrySpec {
  readonly name: string;
  readonly content?: string | Uint8Array | undefined;
  readonly typeFlag?: string | undefined;
  readonly linkName?: string | undefined;
  readonly mode?: number | undefined;
  readonly paxPath?: string | undefined;
}

function writeAscii(buf: Uint8Array, offset: number, maxLen: number, text: string): void {
  const bytes = new TextEncoder().encode(text);
  const len = Math.min(bytes.byteLength, maxLen);
  buf.set(bytes.subarray(0, len), offset);
}

function writeOctal(buf: Uint8Array, offset: number, width: number, value: number): void {
  const str = value.toString(8).padStart(width - 1, '0');
  writeAscii(buf, offset, width - 1, str);
  buf[offset + width - 1] = 0;
}

function buildTarBlock(spec: {
  readonly name: string;
  readonly size: number;
  readonly typeFlag: string;
  readonly mode: number;
  readonly linkName?: string | undefined;
}): Uint8Array {
  const header = new Uint8Array(512);
  writeAscii(header, 0, 100, spec.name);
  writeOctal(header, 100, 8, spec.mode);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, spec.size);
  writeOctal(header, 136, 12, 1_700_000_000);
  // Checksum placeholder = 8 spaces
  header.fill(0x20, 148, 156);
  header[156] = spec.typeFlag.charCodeAt(0);
  if (spec.linkName) {
    writeAscii(header, 157, 100, spec.linkName);
  }
  writeAscii(header, 257, 6, 'ustar\0');
  writeAscii(header, 263, 2, '00');
  let sum = 0;
  for (let i = 0; i < 512; i += 1) {
    sum += header[i]!;
  }
  const cksum = sum.toString(8).padStart(6, '0');
  writeAscii(header, 148, 6, cksum);
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

function makePaxRecord(key: string, value: string): Uint8Array {
  const body = ` ${key}=${value}\n`;
  const bodyBytes = new TextEncoder().encode(body);
  let totalLen = bodyBytes.byteLength + 1;
  while (String(totalLen).length + bodyBytes.byteLength !== totalLen) {
    totalLen = String(totalLen).length + bodyBytes.byteLength;
  }
  return new TextEncoder().encode(`${totalLen}${body}`);
}

function buildTarGz(entries: readonly TarEntrySpec[]): Uint8Array<ArrayBuffer> {
  const chunks: Uint8Array[] = [];
  for (const entry of entries) {
    if (entry.paxPath !== undefined) {
      const paxPayload = makePaxRecord('path', entry.paxPath);
      chunks.push(buildTarBlock({ name: 'PaxHeader/entry', size: paxPayload.byteLength, typeFlag: 'x', mode: 0o644 }));
      chunks.push(paxPayload);
      const paxPad = (512 - (paxPayload.byteLength % 512)) % 512;
      if (paxPad > 0) chunks.push(new Uint8Array(paxPad));
    }
    const payload =
      entry.content === undefined
        ? new Uint8Array(0)
        : typeof entry.content === 'string'
          ? new TextEncoder().encode(entry.content)
          : entry.content;
    const typeFlag = entry.typeFlag ?? '0';
    const mode = entry.mode ?? (typeFlag === '5' ? 0o755 : 0o755);
    chunks.push(
      buildTarBlock({
        name: entry.name,
        size: payload.byteLength,
        typeFlag,
        mode,
        linkName: entry.linkName,
      }),
    );
    if (payload.byteLength > 0) {
      chunks.push(payload);
      const pad = (512 - (payload.byteLength % 512)) % 512;
      if (pad > 0) chunks.push(new Uint8Array(pad));
    }
  }
  // Two 512-byte zero end-of-archive blocks
  chunks.push(new Uint8Array(1024));
  const totalLen = chunks.reduce((acc, c) => acc + c.byteLength, 0);
  const tar = new Uint8Array(totalLen);
  let pos = 0;
  for (const c of chunks) {
    tar.set(c, pos);
    pos += c.byteLength;
  }
  const gz = gzipSync(tar);
  return Uint8Array.from(gz);
}

/** A program that answers `--version`, as an update asks it to. */
function standIn(name: string, version: string): string {
  return `#!/bin/sh\necho ${name} ${version}\n`;
}

describe('multi-binary archive extraction and unified DaemonAutoUpdater', () => {
  test('defaultReleaseAssetName matches unified release archive naming across Linux and macOS', () => {
    expect(defaultReleaseAssetName('linux', 'x64')).toBe('goodvibes-v4-linux-x64.tar.gz');
    expect(defaultReleaseAssetName('linux', 'arm64')).toBe('goodvibes-v4-linux-arm64.tar.gz');
    expect(defaultReleaseAssetName('darwin', 'x64')).toBe('goodvibes-v4-darwin-x64.tar.gz');
    expect(defaultReleaseAssetName('darwin', 'arm64')).toBe('goodvibes-v4-darwin-arm64.tar.gz');
  });

  test('downloads .tar.gz + SHA256SUMS.txt, verifies SHA-256, extracts, and atomically swaps all 3 binaries + web-dist', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-archive-swap-'));
    try {
      const binDir = join(dir, 'runtime');
      mkdirSync(join(binDir, 'web-dist', 'assets'), { recursive: true });

      const daemonPath = join(binDir, 'goodvibes-daemon');
      const cliPath = join(binDir, 'goodvibes');
      const agentPath = join(binDir, 'goodvibes-agent');

      writeFileSync(daemonPath, 'daemon-v4.0.0', 'utf8');
      writeFileSync(cliPath, 'cli-v4.0.0', 'utf8');
      writeFileSync(agentPath, 'agent-v4.0.0', 'utf8');
      writeFileSync(join(binDir, 'web-dist', 'index.html'), '<html>v4.0.0</html>', 'utf8');
      writeFileSync(join(binDir, 'web-dist', 'assets', 'old.js'), 'console.log("old")', 'utf8');

      const archiveBytes = buildTarGz([
        { name: 'goodvibes', content: standIn('goodvibes', '4.1.0') },
        { name: 'goodvibes-agent', content: standIn('goodvibes-agent', '4.1.0') },
        { name: 'goodvibes-daemon', content: standIn('goodvibes-daemon', '4.1.0') },
        { name: 'web-dist/', typeFlag: '5' },
        { name: 'web-dist/index.html', content: '<html>v4.1.0</html>' },
        { name: 'web-dist/assets/', typeFlag: '5' },
        { name: 'web-dist/assets/app.js', content: 'console.log("v4.1.0")' },
      ]);
      const archiveSha = createHash('sha256').update(archiveBytes).digest('hex');
      const assetName = defaultReleaseAssetName('linux', 'x64');

      let sumsTxtHits = 0;
      let legacySumsHits = 0;
      let installedFrom = '';
      let installedTo = '';

      const updater = new DaemonAutoUpdater({
        enabled: true,
        currentVersion: '4.0.0',
        binaryPath: daemonPath,
        assetName,
        releasesLatestUrl: 'https://releases.example.test/repos/gv/releases/latest',
        isIdle: () => true,
        onInstalled: (from, to) => {
          installedFrom = from;
          installedTo = to;
        },
        requestRestart: () => ({ ok: true }),
        fetchImpl: async (input) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          if (url.endsWith('/releases/latest')) {
            return Response.json({
              tag_name: 'v4.1.0',
              assets: [
                { name: assetName, browser_download_url: `https://releases.example.test/download/${assetName}` },
                { name: 'SHA256SUMS', browser_download_url: 'https://releases.example.test/download/SHA256SUMS' },
                { name: 'SHA256SUMS.txt', browser_download_url: 'https://releases.example.test/download/SHA256SUMS.txt' },
              ],
            });
          }
          if (url.endsWith('/SHA256SUMS.txt')) {
            sumsTxtHits += 1;
            return new Response(`${archiveSha}  ${assetName}\n`, { status: 200 });
          }
          if (url.endsWith('/SHA256SUMS')) {
            legacySumsHits += 1;
            return new Response(`${'0'.repeat(64)}  ${assetName}\n`, { status: 200 });
          }
          return new Response(archiveBytes, { status: 200 });
        },
      });

      const outcome = await updater.checkNow();
      expect(outcome.status).toBe('updated');
      expect(sumsTxtHits).toBe(1);
      expect(legacySumsHits).toBe(0);
      expect(installedFrom).toBe('4.0.0');
      expect(installedTo).toBe('4.1.0');

      // All 3 binaries + web-dist updated together
      expect(readFileSync(daemonPath, 'utf8')).toBe(standIn('goodvibes-daemon', '4.1.0'));
      expect(readFileSync(cliPath, 'utf8')).toBe(standIn('goodvibes', '4.1.0'));
      expect(readFileSync(agentPath, 'utf8')).toBe(standIn('goodvibes-agent', '4.1.0'));
      expect(readFileSync(join(binDir, 'web-dist', 'index.html'), 'utf8')).toBe('<html>v4.1.0</html>');
      expect(readFileSync(join(binDir, 'web-dist', 'assets', 'app.js'), 'utf8')).toBe('console.log("v4.1.0")');
      expect(existsSync(join(binDir, 'web-dist', 'assets', 'old.js'))).toBe(false);

      // Every binary preserved its .previous + .previous.version sidecar
      expect(readFileSync(`${daemonPath}.previous`, 'utf8')).toBe('daemon-v4.0.0');
      expect(readFileSync(`${cliPath}.previous`, 'utf8')).toBe('cli-v4.0.0');
      expect(readFileSync(`${agentPath}.previous`, 'utf8')).toBe('agent-v4.0.0');
      expect(readFileSync(`${daemonPath}.previous.version`, 'utf8').trim()).toBe('4.0.0');
      expect(readFileSync(`${cliPath}.previous.version`, 'utf8').trim()).toBe('4.0.0');
      expect(readFileSync(`${agentPath}.previous.version`, 'utf8').trim()).toBe('4.0.0');
      expect(readFileSync(join(binDir, 'web-dist.previous', 'index.html'), 'utf8')).toBe('<html>v4.0.0</html>');

      // Zero leaked stage or backup artifacts in runtime dir
      const leftover = readdirSync(binDir).filter((f) => f.includes('.staged') || f.includes('update-stage') || f.includes('prev-bak'));
      expect(leftover).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('refuses unsafe archives, one there is no room for and programs that do not run, without touching live binaries', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-archive-adv-'));
    try {
      const binDir = join(dir, 'runtime');
      mkdirSync(binDir, { recursive: true });
      const daemonPath = join(binDir, 'goodvibes-daemon');
      const cliPath = join(binDir, 'goodvibes');
      const agentPath = join(binDir, 'goodvibes-agent');
      writeFileSync(daemonPath, 'daemon-v4.0.0', 'utf8');
      writeFileSync(cliPath, 'cli-v4.0.0', 'utf8');
      writeFileSync(agentPath, 'agent-v4.0.0', 'utf8');

      const tarSlip = buildTarGz([
        { name: 'goodvibes-daemon', content: 'ok' },
        { name: '../escape', content: 'pwn' },
      ]);

      const paxSlip = buildTarGz([
        { name: 'goodvibes-daemon', content: 'ok' },
        { name: 'web-dist/placeholder', paxPath: 'web-dist/../../escape.txt', content: 'pwn' },
      ]);

      const symlinkTar = buildTarGz([
        { name: 'goodvibes-daemon', content: 'ok' },
        { name: 'web-dist/evil-link', typeFlag: '2', linkName: '/etc/shadow' },
      ]);

      const hardlinkTar = buildTarGz([
        { name: 'goodvibes-daemon', content: 'ok' },
        { name: 'web-dist/evil-hardlink', typeFlag: '1', linkName: 'goodvibes-daemon' },
      ]);

      const fifoTar = buildTarGz([
        { name: 'goodvibes-daemon', content: 'ok' },
        { name: 'web-dist/pipe', typeFlag: '6' },
      ]);

      const unexpectedExeTar = buildTarGz([
        { name: 'goodvibes-daemon', content: 'ok' },
        { name: 'evil-helper', content: '#!/bin/sh\necho pwn\n' },
      ]);

      // Small to download, and bigger than what is free once it is unpacked
      const big = buildTarGz([{ name: 'goodvibes-daemon', content: new Uint8Array(3_000_000) }]);
      expect(big.byteLength).toBeLessThan(100_000);

      // Programs that would leave nothing that runs, or an older version, in place of the one that works
      const notRunning = buildTarGz([
        { name: 'goodvibes-daemon', content: '#!/bin/sh\necho "error: cannot open shared object file" >&2\nexit 127\n' },
      ]);
      const otherVersion = buildTarGz([
        { name: 'goodvibes-daemon', content: standIn('goodvibes-daemon', '4.4.0') },
        { name: 'goodvibes', content: standIn('goodvibes', '4.3.0') },
      ]);

      const cases: ReadonlyArray<{ readonly label: string; readonly bytes: Uint8Array<ArrayBuffer>; readonly pattern: RegExp; readonly free?: number }> = [
        { label: 'tar-slip', bytes: tarSlip, pattern: /unsafe archive entry path/i },
        { label: 'pax-slip', bytes: paxSlip, pattern: /unsafe archive entry path/i },
        { label: 'symlink', bytes: symlinkTar, pattern: /symlink|link target/i },
        { label: 'hardlink', bytes: hardlinkTar, pattern: /hardlink|link target/i },
        { label: 'fifo', bytes: fifoTar, pattern: /unsafe tar entry type/i },
        { label: 'unexpected-exe', bytes: unexpectedExeTar, pattern: /unexpected file entry/i },
        { label: 'no room', bytes: big, pattern: /not enough space on the disk: 4\.4\.0 needs 4 MB in .*, and 2 MB are free\. 4\.0\.0 stays/, free: 2_000_000 },
        { label: 'does not run', bytes: notRunning, pattern: /goodvibes-daemon does not run on this computer: cannot open shared object file\. 4\.0\.0 stays/ },
        { label: 'another version', bytes: otherVersion, pattern: /goodvibes is not 4\.4\.0: it says "goodvibes 4\.3\.0"\. 4\.0\.0 stays/ },
      ];

      for (const c of cases) {
        const sha = createHash('sha256').update(c.bytes).digest('hex');
        const updater = new DaemonAutoUpdater({
          enabled: true,
          currentVersion: '4.0.0',
          binaryPath: daemonPath,
          assetName: 'goodvibes-v4-linux-x64.tar.gz',
          releasesLatestUrl: 'https://releases.example.test/latest',
          freeSpaceIn: () => c.free,
          isIdle: () => true,
          requestRestart: () => ({ ok: true }),
          fetchImpl: async (input) => {
            const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
            if (url.endsWith('/latest')) {
              return Response.json({
                version: '4.4.0',
                assetUrl: 'https://releases.example.test/goodvibes-v4-linux-x64.tar.gz',
                sha256: sha,
              });
            }
            return new Response(c.bytes, { status: 200 });
          },
        });
        const res = await updater.checkNow();
        expect(res.status).toBe('error');
        if (res.status === 'error') {
          expect(res.error).toMatch(c.pattern);
        }
        // Live binaries untouched and no leftover staged files
        expect(readFileSync(daemonPath, 'utf8')).toBe('daemon-v4.0.0');
        expect(readFileSync(cliPath, 'utf8')).toBe('cli-v4.0.0');
        expect(readFileSync(agentPath, 'utf8')).toBe('agent-v4.0.0');
        expect(existsSync(join(dir, 'escape'))).toBe(false);
        expect(readdirSync(binDir).filter((f) => f.includes('staged') || f.includes('stage') || f.includes('prev-bak'))).toEqual([]);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('rolls back all already-swapped binaries and web-dist transactionally when a mid-swap failure occurs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-archive-tx-rollback-'));
    try {
      const binDir = join(dir, 'runtime');
      mkdirSync(join(binDir, 'web-dist'), { recursive: true });

      const cliPath = join(binDir, 'goodvibes');
      const agentPath = join(binDir, 'goodvibes-agent');
      const daemonPath = join(binDir, 'goodvibes-daemon');
      const webIndexPath = join(binDir, 'web-dist', 'index.html');

      writeFileSync(cliPath, 'cli-v4.0.0', 'utf8');
      writeFileSync(agentPath, 'agent-v4.0.0', 'utf8');
      writeFileSync(daemonPath, 'daemon-v4.0.0', 'utf8');
      writeFileSync(webIndexPath, '<html>v4.0.0</html>', 'utf8');

      // Pre-existing .previous copies from an earlier update MUST also be preserved on transactional abort
      writeFileSync(`${cliPath}.previous`, 'cli-v3.9.0', 'utf8');
      writeFileSync(`${agentPath}.previous`, 'agent-v3.9.0', 'utf8');
      writeFileSync(`${daemonPath}.previous`, 'daemon-v3.9.0', 'utf8');

      const archiveBytes = buildTarGz([
        { name: 'goodvibes', content: standIn('goodvibes', '4.1.0') },
        { name: 'goodvibes-agent', content: standIn('goodvibes-agent', '4.1.0') },
        { name: 'goodvibes-daemon', content: standIn('goodvibes-daemon', '4.1.0') },
        { name: 'web-dist/index.html', content: '<html>v4.1.0</html>' },
      ]);
      const archiveSha = createHash('sha256').update(archiveBytes).digest('hex');

      const swappedOrder: string[] = [];
      let restartCalled = false;

      const updater = new DaemonAutoUpdater({
        enabled: true,
        currentVersion: '4.0.0',
        binaryPath: daemonPath,
        assetName: 'goodvibes-v4-linux-x64.tar.gz',
        releasesLatestUrl: 'https://releases.example.test/latest',
        isIdle: () => true,
        requestRestart: () => {
          restartCalled = true;
          return { ok: true };
        },
        beforeTargetSwap: (targetPath) => {
          swappedOrder.push(targetPath);
          // Fail AFTER `goodvibes-daemon` and `goodvibes` have already been swapped!
          if (targetPath === agentPath) {
            throw new Error('simulated EIO mid-swap on goodvibes-agent');
          }
        },
        fetchImpl: async (input) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          if (url.endsWith('/latest')) {
            return Response.json({
              version: '4.1.0',
              assetUrl: 'https://releases.example.test/goodvibes-v4-linux-x64.tar.gz',
              sha256: archiveSha,
            });
          }
          return new Response(archiveBytes, { status: 200 });
        },
      });

      const outcome = await updater.checkNow();
      expect(outcome.status).toBe('error');
      if (outcome.status === 'error') {
        expect(outcome.error).toContain('simulated EIO mid-swap');
      }
      expect(restartCalled).toBe(false);
      expect(updater.getStatus().paused).toBe(false);
      // Confirm 2 earlier targets really ran before failure triggered rollback
      expect(swappedOrder).toEqual([daemonPath, cliPath, agentPath]);

      // ALL 3 live binaries + web-dist MUST remain intact at v4.0.0
      expect(readFileSync(cliPath, 'utf8')).toBe('cli-v4.0.0');
      expect(readFileSync(agentPath, 'utf8')).toBe('agent-v4.0.0');
      expect(readFileSync(daemonPath, 'utf8')).toBe('daemon-v4.0.0');
      expect(readFileSync(webIndexPath, 'utf8')).toBe('<html>v4.0.0</html>');

      // Pre-existing .previous copies MUST also remain intact at v3.9.0
      expect(readFileSync(`${cliPath}.previous`, 'utf8')).toBe('cli-v3.9.0');
      expect(readFileSync(`${agentPath}.previous`, 'utf8')).toBe('agent-v3.9.0');
      expect(readFileSync(`${daemonPath}.previous`, 'utf8')).toBe('daemon-v3.9.0');

      // Zero leaked temp artifacts
      const leftover = readdirSync(binDir).filter((f) => f.includes('staged') || f.includes('stage') || f.includes('prev-bak'));
      expect(leftover).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
