import { createHash } from 'node:crypto';
import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentDriver } from '@goodvibes/driver-core';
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

describe('Area 8 (Daemon) R9 burn-down regressions', () => {
  test('[R9 P1 #1] turnExecutor rethrows sendTurn errors for outbox retry/backoff (preserving delegatedChildSessions), DLQ, and abort settlement', async () => {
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
              // 2) `onApprovalDetailed` takes the fail-closed autonomous path instead of blocking for interactive owner approval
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
    daemon.engine.configureOutboxWorker({ retryBaseMs: 20, retryMaxMs: 50 });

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
      let childSessionId = '';
      const unsubDelegated = daemon.sink.subscribe((env) => {
        if (childSessionId && env.sessionId === childSessionId) {
          if (env.event.type === 'turn.completed') {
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
        childSessionId = spawnRes.result!.sessionId;

        const delegatedOutcome = await delegatedDonePromise;
        expect(delegatedOutcome).toEqual({
          type: 'turn.completed',
          content: 'delegated-recovered-on-attempt-2',
        });
        expect(attemptsByPrompt.get('TRANSIENT_DELEGATED')).toBe(2);
        // Delegated child remained tracked as running & autonomous on retry attempt 2
        expect(delegatedRetryFleetStatus).toBe('running');
        expect(delegatedRetryApprovalReason ?? '').toMatch(/Autonomous session deferred to owner approval/i);
        expect(daemon.sink.listApprovals().filter((a) => a.sessionId === childSessionId)).toHaveLength(0);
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

  test('[R9 P2 #2] autoUpdater.checkNow() defers while a turn is in outbox retry backoff (and when pending outbox rows exist)', async () => {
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
    daemon.engine.configureOutboxWorker({ retryBaseMs: 60_000, retryMaxMs: 60_000 });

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

  test('[R9 P2 #3] browserSessions and wsTickets partition eviction per principal so peer/device floods cannot evict owner sessions or tickets', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r9-eviction-'));

    const daemon = await startDaemon({
      port: 0,
      host: '127.0.0.1',
      dataDir: join(dir, 'data'),
      dbPath: join(dir, 'data', 'goodvibes.db'),
      writeDiscoveryFile: false,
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

      // 1. Issue owner browser session cookie & owner WS ticket BEFORE the flood
      const ownerCookieRes = await fetch(`${daemon.url}/api/browser-session`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${daemon.token}`, Origin: daemon.url },
      });
      expect(ownerCookieRes.status).toBe(200);
      const ownerCookie = extractSessionCookie(ownerCookieRes);
      expect(ownerCookie.startsWith('gv_session=')).toBe(true);

      const ownerTicketRes = await fetch(`${daemon.url}/api/ws-ticket`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${daemon.token}`, Origin: 'tauri://localhost' },
      });
      expect(ownerTicketRes.status).toBe(200);
      const ownerTicket = ((await ownerTicketRes.json()) as { ticket: string }).ticket;
      expect(ownerTicket.length).toBeGreaterThan(16);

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
