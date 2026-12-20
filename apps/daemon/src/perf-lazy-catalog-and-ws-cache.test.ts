import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import ts from 'typescript';
import { z } from 'zod';
import type { ModuleContext, RpcMethodRegistration } from '@goodvibes/contracts';
import { decodeRelayPairingPayload, RELAY_CODE_HEADER, RELAY_VIA_HEADER } from '@goodvibes/mod-remote-access';
import type { AuthPrincipal } from './auth-principals.ts';
import {
  CONTROL_PLANE_RPC_BUDGET_MS,
  createDaemonRpcBudgetMonitor,
  type DaemonBootTiming,
  type RpcBudgetViolationRecord,
} from './daemon-perf.ts';
import { STATIC_MANIFESTS } from './opt-in-manifests.ts';
import { startDaemon, type RunningDaemon } from './server.ts';
import { createWsRevalidationCache, WS_REVALIDATION_CACHE_TTL_MS } from './ws-auth-cache.ts';

const tmpDirs: string[] = [];
const daemons: RunningDaemon[] = [];

function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (daemons.length > 0) {
    const d = daemons.pop()!;
    await d.stop().catch(() => {});
  }
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

async function callRpc<T = unknown>(
  baseUrl: string,
  token: string,
  method: string,
  params: unknown = {},
): Promise<{ readonly ok: boolean; readonly result?: T; readonly error?: { readonly code: string; readonly message: string } }> {
  const res = await fetch(`${baseUrl}/api/rpc`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ method, params }),
  });
  return (await res.json()) as {
    readonly ok: boolean;
    readonly result?: T;
    readonly error?: { readonly code: string; readonly message: string };
  };
}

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
    ws.addEventListener('open', () => resolveOpen(), { once: true });
    ws.addEventListener('error', () => rejectOpen(new Error('WebSocket failed to open')), { once: true });
  });
}

function waitForWsClose(ws: WebSocket): Promise<{ readonly code: number; readonly reason: string }> {
  if (ws.readyState === WebSocket.CLOSED) {
    return Promise.resolve({ code: 1000, reason: '' });
  }
  return new Promise<{ readonly code: number; readonly reason: string }>((resolveClose) => {
    ws.addEventListener(
      'close',
      (ev) => resolveClose({ code: ev.code, reason: ev.reason }),
      { once: true },
    );
  });
}

function waitForWsPredicate(
  ws: WebSocket,
  predicate: (parsed: Record<string, unknown>) => boolean,
): Promise<Record<string, unknown>> {
  return new Promise<Record<string, unknown>>((resolveMsg, rejectMsg) => {
    const onMessage = (ev: MessageEvent): void => {
      try {
        const parsed = JSON.parse(String(ev.data)) as Record<string, unknown>;
        if (predicate(parsed)) {
          ws.removeEventListener('message', onMessage);
          ws.removeEventListener('close', onClose);
          resolveMsg(parsed);
        }
      } catch {
        // Ignore non-JSON frames
      }
    };
    const onClose = (ev: CloseEvent): void => {
      ws.removeEventListener('message', onMessage);
      rejectMsg(new Error(`WebSocket closed (${ev.code}: ${ev.reason}) before matching frame arrived`));
    };
    ws.addEventListener('message', onMessage);
    ws.addEventListener('close', onClose, { once: true });
  });
}

describe('WL-P1-G5-03 + WL-P1-G5-BR3: Lazy opt-in-catalog module loading', () => {
  test('opt-in-catalog.ts has zero top-level runtime imports of opt-in modules and only static-literal dynamic imports', () => {
    const catalogPath = resolve(import.meta.dir, 'opt-in-catalog.ts');
    const sourceText = readFileSync(catalogPath, 'utf8');
    const sf = ts.createSourceFile(catalogPath, sourceText, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);

    const optInPkgRe = /^@goodvibes\/(?:mod-|forge-gitlab$|forge-forgejo$|tracker-|secrets-1password$)/;
    const runtimeOptInImports: string[] = [];
    const dynamicLiteralSpecs = new Set<string>();
    const nonLiteralDynamicImports: string[] = [];

    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        const spec = node.moduleSpecifier.text;
        const isTypeOnly = Boolean(node.importClause?.isTypeOnly);
        if (!isTypeOnly && optInPkgRe.test(spec)) {
          runtimeOptInImports.push(spec);
        }
      } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const firstArg = node.arguments[0];
        if (firstArg && ts.isStringLiteral(firstArg)) {
          dynamicLiteralSpecs.add(firstArg.text);
        } else {
          nonLiteralDynamicImports.push(node.getText(sf));
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);

    expect(runtimeOptInImports).toEqual([]);
    expect(nonLiteralDynamicImports).toEqual([]);
    expect(Object.keys(STATIC_MANIFESTS).length).toBe(35);
    for (const id of Object.keys(STATIC_MANIFESTS)) {
      expect(dynamicLiteralSpecs.has(`@goodvibes/${id}`)).toBe(true);
    }
  });

  test('disabled opt-in modules execute zero DDL at boot and dynamically load on demand via modules.setEnabled', async () => {
    const dataDir = makeTmp('gv-lazy-optin-');
    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      enforceSingleWriter: false,
    });
    daemons.push(daemon);

    const listRes = await callRpc<{ modules: Array<{ id: string; enabled: boolean; builtIn: boolean }> }>(
      daemon.url,
      daemon.token,
      'modules.list',
    );
    expect(listRes.ok).toBe(true);
    const optInListed = (listRes.result?.modules ?? []).filter((m) => !m.builtIn);
    expect(optInListed.length).toBe(35);
    expect(optInListed.every((m) => m.enabled === false)).toBe(true);

    const tablesBefore = daemon.sink.db
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'mod_%'")
      .all()
      .map((r) => r.name);
    expect(tablesBefore).toEqual([]);

    const enableRes = await callRpc<{ ok: boolean; moduleId: string; enabled: boolean }>(
      daemon.url,
      daemon.token,
      'modules.setEnabled',
      { moduleId: 'mod-bookmarks', enabled: true },
    );
    expect(enableRes.ok).toBe(true);
    expect(enableRes.result?.enabled).toBe(true);

    const saveRes = await callRpc<{ id: string }>(daemon.url, daemon.token, 'bookmarks.save', {
      url: 'https://example.com/docs',
      title: 'Lazy Bookmark',
      tags: ['perf'],
    });
    expect(saveRes.ok).toBe(true);

    const disableRes = await callRpc<{ ok: boolean; enabled: boolean }>(
      daemon.url,
      daemon.token,
      'modules.setEnabled',
      { moduleId: 'mod-bookmarks', enabled: false },
    );
    expect(disableRes.ok).toBe(true);
    expect(disableRes.result?.enabled).toBe(false);
    expect(daemon.registry.has('mod-bookmarks')).toBe(false);
  });
});

describe('WL-P1-G5-04: Daemon boot timing, perf metrics RPC, and control-plane budget warnings', () => {
  test('daemon.bootTiming, daemon.transport.metrics, and daemon.perf.metrics expose all cold-start phase timings and RPC latency', async () => {
    const dataDir = makeTmp('gv-boot-timing-');
    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      enforceSingleWriter: false,
    });
    daemons.push(daemon);

    const assertValidBootTiming = (bt: DaemonBootTiming | undefined): void => {
      expect(bt).toBeDefined();
      expect(typeof bt!.lockMs).toBe('number');
      expect(typeof bt!.vaultMs).toBe('number');
      expect(typeof bt!.sqliteMs).toBe('number');
      expect(typeof bt!.modulesMs).toBe('number');
      expect(typeof bt!.listenMs).toBe('number');
      expect(typeof bt!.totalBootMs).toBe('number');
      expect(typeof bt!.startedAt).toBe('number');
      expect(bt!.lockMs).toBeGreaterThanOrEqual(0);
      expect(bt!.vaultMs).toBeGreaterThanOrEqual(0);
      expect(bt!.sqliteMs).toBeGreaterThanOrEqual(0);
      expect(bt!.modulesMs).toBeGreaterThanOrEqual(0);
      expect(bt!.listenMs).toBeGreaterThanOrEqual(0);
      expect(bt!.totalBootMs).toBeGreaterThanOrEqual(0);
      expect(bt!.startedAt).toBeGreaterThan(1_700_000_000_000);
    };

    assertValidBootTiming(daemon.bootTiming);

    // Invoke a control-plane RPC so latency samples are recorded
    const snapRes = await callRpc(daemon.url, daemon.token, 'shell.snapshot', {});
    expect(snapRes.ok).toBe(true);

    const transportRes = await callRpc<{
      bootTiming: DaemonBootTiming;
      rpcLatency: unknown;
      sseClients: number;
    }>(daemon.url, daemon.token, 'daemon.transport.metrics', {});
    expect(transportRes.ok).toBe(true);
    assertValidBootTiming(transportRes.result?.bootTiming);
    expect(transportRes.result?.rpcLatency).toBeDefined();

    const perfRes = await callRpc<{
      bootTiming: DaemonBootTiming;
      rpcLatency: unknown;
      controlPlaneBudgetsMs: Record<string, number>;
      controlPlaneLatency: Record<string, { count: number; budgetMs: number }>;
      budgetViolations: readonly RpcBudgetViolationRecord[];
    }>(daemon.url, daemon.token, 'daemon.perf.metrics', {});
    expect(perfRes.ok).toBe(true);
    assertValidBootTiming(perfRes.result?.bootTiming);
    expect(perfRes.result?.rpcLatency).toBeDefined();
    expect(perfRes.result?.controlPlaneBudgetsMs['shell.snapshot']).toBe(100);
    expect(perfRes.result?.controlPlaneBudgetsMs['session.detail']).toBe(100);
    expect(perfRes.result?.controlPlaneBudgetsMs['approval.resolve']).toBe(50);
    expect(perfRes.result?.controlPlaneBudgetsMs['autonomy.set']).toBe(50);
    expect(perfRes.result?.controlPlaneLatency['shell.snapshot']?.count).toBeGreaterThanOrEqual(1);
    expect(Array.isArray(perfRes.result?.budgetViolations)).toBe(true);
  });

  test('control-plane RPC budget monitor emits structured warning when an RPC exceeds its budget', async () => {
    let fakePerf = 1000;
    const warnings: RpcBudgetViolationRecord[] = [];
    const monitor = createDaemonRpcBudgetMonitor({
      clockNow: () => 1_750_000_000_000,
      perfNow: () => fakePerf,
      onBudgetExceeded: (v) => warnings.push(v),
    });

    const registered = new Map<string, (input: unknown) => Promise<unknown>>();
    const baseCtx: ModuleContext = {
      registerRpc: <TInput, TOutput>(reg: RpcMethodRegistration<TInput, TOutput>) => {
        registered.set(reg.method, async (input: unknown) => reg.handler(input as TInput));
      },
      publishEvent: () => {
        throw new Error('not used');
      },
    };
    const wrappedCtx = monitor.wrapModuleContext(baseCtx);

    wrappedCtx.registerRpc({
      method: 'shell.snapshot',
      riskClass: 'read',
      description: 'Test snapshot',
      inputSchema: z.object({}),
      handler: async () => {
        fakePerf += 145; // exceeds 100ms budget
        return { ok: true };
      },
    });
    wrappedCtx.registerRpc({
      method: 'approval.resolve',
      riskClass: 'write',
      description: 'Test approval resolve',
      inputSchema: z.object({}),
      handler: async () => {
        fakePerf += 20; // within 50ms budget
        return { ok: true };
      },
    });
    wrappedCtx.registerRpc({
      method: 'autonomy.set',
      riskClass: 'admin',
      description: 'Test autonomy set',
      inputSchema: z.object({}),
      handler: async () => {
        fakePerf += 75; // exceeds 50ms budget
        return { ok: true };
      },
    });

    await registered.get('shell.snapshot')!({});
    await registered.get('approval.resolve')!({});
    await registered.get('autonomy.set')!({});

    expect(warnings.length).toBe(2);
    expect(warnings[0]).toEqual({
      method: 'shell.snapshot',
      elapsedMs: 145,
      budgetMs: CONTROL_PLANE_RPC_BUDGET_MS['shell.snapshot']!,
      ts: 1_750_000_000_000,
    });
    expect(warnings[1]).toEqual({
      method: 'autonomy.set',
      elapsedMs: 75,
      budgetMs: CONTROL_PLANE_RPC_BUDGET_MS['autonomy.set']!,
      ts: 1_750_000_000_000,
    });
    expect(monitor.getBudgetViolations().length).toBe(2);
    expect(monitor.getLocalLatencyMetrics()['approval.resolve']?.budgetExceededCount).toBe(0);
    expect(monitor.getLocalLatencyMetrics()['shell.snapshot']?.budgetExceededCount).toBe(1);
  });
});

describe('WL-P1-G5-BR2: Per-connection WS revalidation cache & instant mid-stream revocation', () => {
  test('createWsRevalidationCache reuses principal within 500ms TTL and invalidates immediately on generation bump or expiry', () => {
    let clockMs = 1_750_000_000_000;
    let perfMs = 10_000;
    let authGen = 1;
    let liveCalls = 0;
    let active = true;
    const ownerPrincipal: AuthPrincipal = { kind: 'owner', authSource: 'token' };

    const cache = createWsRevalidationCache({
      clockNow: () => clockMs,
      perfNow: () => perfMs,
      getAuthGeneration: () => authGen,
      validateLive: () => {
        liveCalls += 1;
        if (!active) return { ok: false, code: 4001, reason: 'Revoked' };
        return { ok: true, principal: ownerPrincipal, cookieExpiresAt: clockMs + 250 };
      },
    });

    // Streaming burst of 100 chunks within 50ms -> ONLY 1 live validation!
    for (let i = 0; i < 100; i += 1) {
      const res = cache.revalidate();
      expect(res.ok).toBe(true);
      clockMs += 0.5;
      perfMs += 0.5;
    }
    expect(liveCalls).toBe(1);
    expect(cache.getStats()).toEqual({ hits: 99, misses: 1 });

    // Instant event-driven invalidation (0ms elapsed!) when logout/revoke bumps generation
    active = false;
    authGen += 1;
    const revokedRes = cache.revalidate();
    expect(revokedRes.ok).toBe(false);
    if (!revokedRes.ok) {
      expect(revokedRes.code).toBe(4001);
    }
    expect(liveCalls).toBe(2);

    // Re-activate and verify cookieExpiresAt caps the 500ms TTL
    active = true;
    authGen += 1;
    const fresh = cache.revalidate();
    expect(fresh.ok).toBe(true);
    expect(liveCalls).toBe(3);

    // Advance 300ms (< 500ms TTL, > 250ms cookieExpiresAt) -> MUST revalidate!
    clockMs += 300;
    perfMs += 300;
    expect(WS_REVALIDATION_CACHE_TTL_MS).toBe(500);
    cache.revalidate();
    expect(liveCalls).toBe(4);
  });

  test('mid-stream /api/logout, remote.revokeDevice, and relay.codes.revoke close active streaming WebSockets immediately with zero post-revocation frames', async () => {
    const dataDir = makeTmp('gv-ws-midstream-revoke-');
    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      enforceSingleWriter: false,
    });
    daemons.push(daemon);

    // Enable mod-remote-access for device + relay code revocation proofs
    const enableRa = await callRpc(daemon.url, daemon.token, 'modules.setEnabled', {
      moduleId: 'mod-remote-access',
      enabled: true,
    });
    expect(enableRa.ok).toBe(true);

    // Helper to open a subscribed control WS so we know every broadcast actually flushed
    const openControlWs = async (): Promise<{
      readonly ws: WebSocket;
      readonly waitForTitle: (title: string) => Promise<void>;
    }> => {
      const ws = openBunWebSocket(daemon.wsUrl, {
        Authorization: `Bearer ${daemon.token}`,
      });
      await waitForWsOpen(ws);
      const snapPromise = waitForWsPredicate(ws, (f) => f['kind'] === 'snapshot');
      ws.send(JSON.stringify({ kind: 'subscribe' }));
      await snapPromise;
      return {
        ws,
        waitForTitle: async (title: string) => {
          await waitForWsPredicate(ws, (f) => {
            if (f['kind'] !== 'event') return false;
            const env = f['envelope'] as { event?: { type?: string; session?: { title?: string } } } | undefined;
            return env?.event?.type === 'session.created' && env.event.session?.title === title;
          });
        },
      };
    };

    const control = await openControlWs();
    const project = daemon.engine.upsertProject({ name: 'StreamProj', path: dataDir });

    try {
      // --- Case A: Mid-stream browser cookie session /api/logout ---
      const cookieRes = await fetch(`${daemon.url}/api/browser-session`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${daemon.token}`,
          origin: daemon.url,
        },
      });
      expect(cookieRes.status).toBe(200);
      const setCookie = cookieRes.headers.get('set-cookie') ?? '';
      const cookiePair = setCookie.split(';')[0] ?? '';
      expect(cookiePair.startsWith('gv_session=')).toBe(true);

      const cookieWs = openBunWebSocket(daemon.wsUrl, {
        Cookie: cookiePair,
        Origin: daemon.url,
      });
      const cookieReceivedTitles: string[] = [];
      cookieWs.addEventListener('message', (ev) => {
        const frame = JSON.parse(String(ev.data)) as { kind?: string; envelope?: { event?: { type?: string; session?: { title?: string } } } };
        if (frame.kind === 'event' && frame.envelope?.event?.type === 'session.created' && frame.envelope.event.session?.title) {
          cookieReceivedTitles.push(frame.envelope.event.session.title);
        }
      });
      await waitForWsOpen(cookieWs);
      const cookieSnap = waitForWsPredicate(cookieWs, (f) => f['kind'] === 'snapshot');
      cookieWs.send(JSON.stringify({ kind: 'subscribe' }));
      await cookieSnap;

      // Stream a burst of 15 events to warm the per-connection 500ms WS auth cache
      const burstDone = waitForWsPredicate(cookieWs, (f) => {
        const env = f['envelope'] as { event?: { session?: { title?: string } } } | undefined;
        return env?.event?.session?.title === 'cookie-burst-14';
      });
      for (let i = 0; i < 15; i += 1) {
        daemon.engine.createSession({ projectId: project.id, title: `cookie-burst-${i}` });
      }
      await burstDone;

      // Revoke mid-stream via POST /api/logout
      const cookieClosed = waitForWsClose(cookieWs);
      const logoutRes = await fetch(`${daemon.url}/api/logout`, {
        method: 'POST',
        headers: { cookie: cookiePair, origin: daemon.url },
      });
      expect(logoutRes.status).toBe(200);

      // Immediately emit post-logout marker event (within the 500ms TTL window!)
      const postLogoutControl = control.waitForTitle('after-cookie-logout');
      daemon.engine.createSession({ projectId: project.id, title: 'after-cookie-logout' });
      const [cookieCloseEv] = await Promise.all([cookieClosed, postLogoutControl]);
      expect(cookieCloseEv.code).toBe(4001);
      expect(cookieReceivedTitles).not.toContain('after-cookie-logout');

      // --- Case B: Mid-stream device revocation (remote.revokeDevice) ---
      const codeRes = await callRpc<{ code: string }>(daemon.url, daemon.token, 'remote.createPairingCode', {
        label: 'StreamDevice',
        scopes: ['session:read', 'session:write', 'admin'],
      });
      expect(codeRes.ok).toBe(true);
      const redeemRes = await callRpc<{ device: { id: string }; bearerToken: string }>(
        daemon.url,
        daemon.token,
        'remote.redeemPairingCode',
        { code: codeRes.result!.code, deviceName: 'StreamDevice', principalId: 'owner' },
      );
      expect(redeemRes.ok).toBe(true);
      const deviceId = redeemRes.result!.device.id;
      const deviceToken = redeemRes.result!.bearerToken;

      const devWs = openBunWebSocket(daemon.wsUrl, {
        Authorization: `Bearer ${deviceToken}`,
      });
      const devReceivedTitles: string[] = [];
      devWs.addEventListener('message', (ev) => {
        const frame = JSON.parse(String(ev.data)) as { kind?: string; envelope?: { event?: { type?: string; session?: { title?: string } } } };
        if (frame.kind === 'event' && frame.envelope?.event?.type === 'session.created' && frame.envelope.event.session?.title) {
          devReceivedTitles.push(frame.envelope.event.session.title);
        }
      });
      await waitForWsOpen(devWs);
      const devSnap = waitForWsPredicate(devWs, (f) => f['kind'] === 'snapshot');
      devWs.send(JSON.stringify({ kind: 'subscribe' }));
      await devSnap;

      const devBurstDone = waitForWsPredicate(devWs, (f) => {
        const env = f['envelope'] as { event?: { session?: { title?: string } } } | undefined;
        return env?.event?.session?.title === 'dev-burst-9';
      });
      for (let i = 0; i < 10; i += 1) {
        daemon.engine.createSession({ projectId: project.id, title: `dev-burst-${i}` });
      }
      await devBurstDone;

      const devClosed = waitForWsClose(devWs);
      const revokeDevRes = await callRpc(daemon.url, daemon.token, 'remote.revokeDevice', { deviceId });
      expect(revokeDevRes.ok).toBe(true);

      const postDevControl = control.waitForTitle('after-device-revoke');
      daemon.engine.createSession({ projectId: project.id, title: 'after-device-revoke' });
      const [devCloseEv] = await Promise.all([devClosed, postDevControl]);
      expect(devCloseEv.code).toBe(4003);
      expect(devReceivedTitles).not.toContain('after-device-revoke');

      // --- Case C: Mid-stream relay code revocation (relay.codes.revoke) ---
      const code2Res = await callRpc<{ code: string }>(daemon.url, daemon.token, 'remote.createPairingCode', {
        label: 'RelayStreamDevice',
        scopes: ['session:read', 'session:write', 'admin'],
      });
      expect(code2Res.ok).toBe(true);
      const redeem2Res = await callRpc<{ device: { id: string } }>(
        daemon.url,
        daemon.token,
        'remote.redeemPairingCode',
        { code: code2Res.result!.code, deviceName: 'RelayStreamDevice', principalId: 'owner' },
      );
      expect(redeem2Res.ok).toBe(true);

      const mintRelay = await callRpc<{ record: { id: string }; payload: string }>(
        daemon.url,
        daemon.token,
        'relay.pairing.mint',
        {
          deviceId: redeem2Res.result!.device.id,
          name: 'stream-relay-code',
          relayUrl: 'wss://relay.goodvibes.example/ws',
        },
      );
      expect(mintRelay.ok).toBe(true);
      const relayCode = decodeRelayPairingPayload(mintRelay.result!.payload).c;
      const relayCodeId = mintRelay.result!.record.id;

      const relayWs = openBunWebSocket(daemon.wsUrl, {
        Authorization: `Bearer ${daemon.token}`,
        [RELAY_VIA_HEADER]: '1',
        [RELAY_CODE_HEADER]: relayCode,
      });
      const relayReceivedTitles: string[] = [];
      relayWs.addEventListener('message', (ev) => {
        const frame = JSON.parse(String(ev.data)) as { kind?: string; envelope?: { event?: { type?: string; session?: { title?: string } } } };
        if (frame.kind === 'event' && frame.envelope?.event?.type === 'session.created' && frame.envelope.event.session?.title) {
          relayReceivedTitles.push(frame.envelope.event.session.title);
        }
      });
      await waitForWsOpen(relayWs);
      const relaySnap = waitForWsPredicate(relayWs, (f) => f['kind'] === 'snapshot');
      relayWs.send(JSON.stringify({ kind: 'subscribe' }));
      await relaySnap;

      const relayBurstDone = waitForWsPredicate(relayWs, (f) => {
        const env = f['envelope'] as { event?: { session?: { title?: string } } } | undefined;
        return env?.event?.session?.title === 'relay-burst-9';
      });
      for (let i = 0; i < 10; i += 1) {
        daemon.engine.createSession({ projectId: project.id, title: `relay-burst-${i}` });
      }
      await relayBurstDone;

      const relayClosed = waitForWsClose(relayWs);
      const revokeRelayRes = await callRpc(daemon.url, daemon.token, 'relay.codes.revoke', { id: relayCodeId });
      expect(revokeRelayRes.ok).toBe(true);

      const postRelayControl = control.waitForTitle('after-relay-revoke');
      daemon.engine.createSession({ projectId: project.id, title: 'after-relay-revoke' });
      const [relayCloseEv] = await Promise.all([relayClosed, postRelayControl]);
      expect(relayCloseEv.code).toBe(4001);
      expect(relayReceivedTitles).not.toContain('after-relay-revoke');
    } finally {
      control.ws.close();
    }
  });
});
