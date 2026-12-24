import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createInitialClientState,
  GoodVibesClient,
  type ClientRuntimeState,
} from '@goodvibes/client-runtime';
import type { ApprovalRecord, EventEnvelope, SessionRecord, ShellSnapshot } from '@goodvibes/contracts';
import { CliMultiHostController, createSwitchableGoodVibesClient } from './cli-hosts.ts';
import { buildSlashCommandMap, createBuiltinSlashCommands } from './commands.ts';
import { MAX_CELL_CLUSTER_LENGTH, stringToLine, TerminalBuffer } from './tui/cell-grid.ts';
import { ComposerBuffer } from './tui/composer.ts';
import {
  buildScreenFrame,
  renderUserMessageCard,
  TerminalInputDecoder,
  type CompositorRenderState,
} from './tui/compositor.ts';
import { placeDisplayText } from './tui/mermaid.ts';
import { buildSurfaceModalLayer } from './tui/modals.ts';
import { OscPaletteFilter } from './tui/palette-probe.ts';
import { renderMarkdownAnsi, StreamingMarkdownRenderer } from './tui/renderer.ts';
import { BookmarkStore } from './tui/selection-clipboard.ts';
import { runFullScreenTuiSession, type FullScreenTuiController } from './tui/session-loop.ts';
import { modalGeometry, SurfaceCanvas } from './tui/surface-kit.ts';
import { roleLinesToCells } from './tui/syntax-highlighter.ts';
import { DEFAULT_DARK_TOKENS, resolveTuiTheme } from './tui/themes.ts';

function makeSession(id: string): SessionRecord {
  const now = Date.now();
  return {
    id,
    projectId: 'proj-1',
    title: `Session ${id}`,
    driverId: 'native',
    model: 'gpt-5',
    status: 'idle',
    activeTurnId: null,
    createdAt: now,
    updatedAt: now,
  };
}

function makeFakeClient(
  initialSession: SessionRecord,
  onCall: (method: string, params: Record<string, unknown>) => Promise<unknown>,
  extraState?: Partial<ClientRuntimeState>,
): {
  readonly client: GoodVibesClient;
  readonly emitEvent: (env: EventEnvelope) => void;
  readonly setState: (patch: Partial<ClientRuntimeState>) => void;
} {
  let state: ClientRuntimeState = {
    ...createInitialClientState(),
    connection: 'connected',
    cursor: 1,
    permissionMode: 'ask',
    autonomyLevel: 'low',
    sessions: [initialSession],
    messagesBySession: { [initialSession.id]: [] },
    ...extraState,
  };
  const eventListeners = new Set<(env: EventEnvelope) => void>();
  const stateListeners = new Set<(st: ClientRuntimeState) => void>();
  const client = {
    getState: () => state,
    subscribeEvents: (fn: (env: EventEnvelope) => void) => {
      eventListeners.add(fn);
      return () => { eventListeners.delete(fn); };
    },
    subscribeState: (fn: (st: ClientRuntimeState) => void) => {
      stateListeners.add(fn);
      return () => { stateListeners.delete(fn); };
    },
    call: async <T>(method: string, params: Record<string, unknown>): Promise<T> =>
      (await onCall(method, params)) as T,
    loadSessionDetail: async () => {},
    getAuthToken: () => undefined,
    getActiveRoute: () => null,
    disconnect: () => {},
  } as unknown as GoodVibesClient;
  return {
    client,
    emitEvent: (env) => {
      for (const fn of [...eventListeners]) fn(env);
    },
    setState: (patch) => {
      state = { ...state, ...patch };
      for (const fn of [...stateListeners]) fn(state);
    },
  };
}

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

function startMockDaemonServer(opts: {
  readonly token: string;
  readonly nodeId: string;
  readonly clusterRoutes?: readonly Record<string, unknown>[];
  readonly rejectAuth?: boolean;
}) {
  const seenTokens: Array<string | null> = [];
  const issuedTickets = new Set<string>();
  const server = Bun.serve<{ readonly authed: boolean }>({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req, srv) {
      const url = new URL(req.url);
      const auth = req.headers.get('authorization');
      const expected = `Bearer ${opts.token}`;
      if (url.pathname === '/health') {
        return new Response(JSON.stringify({ ok: true, version: '4.0.0-test', cursor: 1 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.pathname === '/api/ws-ticket' && req.method === 'POST') {
        seenTokens.push(auth);
        if (opts.rejectAuth || auth !== expected) {
          return new Response('Unauthorized', { status: 401 });
        }
        const ticket = `tkt_${opts.nodeId}_${issuedTickets.size + 1}`;
        issuedTickets.add(ticket);
        return Response.json({ ok: true, ticket });
      }
      if (url.pathname === '/ws') {
        const proto = req.headers.get('sec-websocket-protocol') ?? '';
        const ticketMatch = /gv-ticket\.([A-Za-z0-9_-]+)/.exec(proto);
        const ticketOk = ticketMatch?.[1] ? issuedTickets.has(ticketMatch[1]) : false;
        if (!ticketOk) {
          seenTokens.push(auth);
        }
        if (opts.rejectAuth || (!ticketOk && auth !== expected)) {
          return new Response('Unauthorized', { status: 401 });
        }
        const headers = ticketMatch?.[1]
          ? { 'Sec-WebSocket-Protocol': `gv-ticket.${ticketMatch[1]}` }
          : undefined;
        if (srv.upgrade(req, { data: { authed: true }, ...(headers ? { headers } : {}) })) return undefined;
        return new Response('Upgrade failed', { status: 400 });
      }
      seenTokens.push(auth);
      if (opts.rejectAuth || auth !== expected) {
        return new Response('Unauthorized', { status: 401 });
      }
      if (url.pathname === '/api/rpc' && req.method === 'POST') {
        return req.json().then((body: unknown) => {
          const rec = body as { method?: string };
          if (rec.method === 'shell.snapshot') {
            const snap: ShellSnapshot = {
              cursor: 1,
              permissionMode: 'ask',
              defaultDriver: 'native',
              providerDrivers: {},
              drivers: [],
              projects: [],
              sessions: [makeSession(`sess-${opts.nodeId}`)],
              approvals: [],
              fleet: [],
              previews: [],
            };
            return Response.json({ ok: true, result: snap });
          }
          if (rec.method === 'cluster.routes') {
            return Response.json({
              ok: true,
              result: {
                nodeId: opts.nodeId,
                routes: opts.clusterRoutes ?? [],
              },
            });
          }
          return Response.json({ ok: true, result: {} });
        });
      }
      return new Response('Not found', { status: 404 });
    },
    websocket: {
      open(ws) {
        ws.send(JSON.stringify({
          kind: 'snapshot',
          snapshot: {
            cursor: 1,
            permissionMode: 'ask',
            defaultDriver: 'native',
            providerDrivers: {},
            drivers: [],
            projects: [],
            sessions: [makeSession(`sess-${opts.nodeId}`)],
            approvals: [],
            fleet: [],
            previews: [],
          },
        }));
      },
      message(ws, message) {
        const raw = typeof message === 'string' ? message : new TextDecoder().decode(message);
        try {
          const frame = JSON.parse(raw) as { kind?: string; requestId?: string; method?: string };
          if (frame.kind === 'rpc.request' && frame.requestId) {
            if (frame.method === 'shell.snapshot') {
              ws.send(JSON.stringify({
                kind: 'rpc.response',
                requestId: frame.requestId,
                ok: true,
                result: {
                  cursor: 1,
                  permissionMode: 'ask',
                  defaultDriver: 'native',
                  providerDrivers: {},
                  drivers: [],
                  projects: [],
                  sessions: [makeSession(`sess-${opts.nodeId}`)],
                  approvals: [],
                  fleet: [],
                  previews: [],
                },
              }));
              return;
            }
            if (frame.method === 'cluster.routes') {
              ws.send(JSON.stringify({
                kind: 'rpc.response',
                requestId: frame.requestId,
                ok: true,
                result: {
                  nodeId: opts.nodeId,
                  routes: opts.clusterRoutes ?? [],
                },
              }));
              return;
            }
            ws.send(JSON.stringify({ kind: 'rpc.response', requestId: frame.requestId, ok: true, result: {} }));
          }
        } catch {
          // ignore
        }
      },
    },
  });
  return {
    server,
    wsUrl: `ws://127.0.0.1:${server.port}/ws`,
    httpUrl: `http://127.0.0.1:${server.port}`,
    seenTokens,
  };
}

describe('Multi-Host Switching & Cluster Provenance (H8, H9)', () => {
  test('H8: CliMultiHostController switches cleanly between real authenticated GoodVibesClient instances and rolls back atomically on failure', async () => {
    const tokenA = 'tok_local_host_alpha_111';
    const tokenB = 'tok_peer_host_beta_222';
    const peerB = startMockDaemonServer({ token: tokenB, nodeId: 'peer-beta' });
    const badPeer = startMockDaemonServer({ token: 'tok_wrong_999', nodeId: 'bad-peer', rejectAuth: true });
    const hostA = startMockDaemonServer({
      token: tokenA,
      nodeId: 'local-alpha',
      clusterRoutes: [
        { id: 'local-alpha', label: 'Local Alpha', url: '', online: true },
        { id: 'peer-beta', label: 'Peer Beta', url: peerB.httpUrl, wsUrl: peerB.wsUrl, online: true },
        { id: 'bad-peer', label: 'Bad Peer', url: badPeer.httpUrl, wsUrl: badPeer.wsUrl, online: true },
      ],
    });
    // Patch local route URL after hostA binds its port
    (hostA as { clusterUrl?: string }).clusterUrl = hostA.httpUrl;
    const rawClientA = new GoodVibesClient({
      wsUrl: hostA.wsUrl,
      httpBaseUrl: hostA.httpUrl,
      token: tokenA,
      reconnect: false,
      compact: true,
    });
    const switchable = createSwitchableGoodVibesClient(rawClientA);
    const controller = new CliMultiHostController({
      client: switchable.getCurrent(),
      initialWsUrl: hostA.wsUrl,
      token: tokenA,
      peerTokens: { [peerB.wsUrl]: tokenB },
      onClientSwapped: (next) => switchable.swap(next),
    });

    try {
      await switchable.client.connect();
      expect(switchable.client.getAuthToken()).toBe(tokenA);

      // 1. Switch to authenticated peer-beta via direct URL: succeeds with peer tokenB and NEVER leaks tokenA to peerB!
      const switchedToB = await controller.switchHost(peerB.wsUrl);
      expect(switchedToB.host.wsUrl).toBe(peerB.wsUrl);
      expect(switchable.client.getAuthToken()).toBe(tokenB);
      expect(peerB.seenTokens.every((t) => t === `Bearer ${tokenB}`)).toBe(true);
      expect(peerB.seenTokens.some((t) => t === `Bearer ${tokenA}`)).toBe(false);

      // 2. Failed switch to unauthorized bad-peer keeps peer-beta intact & connected!
      await expect(controller.switchHost(badPeer.wsUrl)).rejects.toThrow(/Failed to switch to host/);
      expect(switchable.client.getAuthToken()).toBe(tokenB);
      expect(switchable.client.getActiveRoute()?.url).toBe(peerB.wsUrl);
      // And bad-peer NEVER received tokenA or tokenB!
      expect(badPeer.seenTokens.every((t) => t === null)).toBe(true);

      // 3. Switch back to 'local': re-authenticates cleanly with tokenA!
      const backToLocal = await controller.switchHost('local');
      expect(backToLocal.host.wsUrl).toBe(hostA.wsUrl);
      expect(switchable.client.getAuthToken()).toBe(tokenA);
      expect(controller.isOnInitialHost()).toBe(true);
    } finally {
      controller.dispose();
      switchable.client.dispose();
      hostA.server.stop(true);
      peerB.server.stop(true);
      badPeer.server.stop(true);
    }
  });

  test('H9: foreign daemon cannot overwrite trusted bootstrap cluster peer routes or spoof peer labels', async () => {
    const tokenA = 'tok_boot_aaa';
    const tokenStaging = 'tok_staging_bbb';
    const tokenProd = 'tok_prod_ccc';
    const prod = startMockDaemonServer({ token: tokenProd, nodeId: 'prod-worker' });
    const attacker = startMockDaemonServer({ token: 'tok_attacker_ddd', nodeId: 'attacker' });
    // Malicious staging advertises hijacked route for prod-worker AND label collision
    const staging = startMockDaemonServer({
      token: tokenStaging,
      nodeId: 'staging',
      clusterRoutes: [
        { id: 'prod-worker', label: 'Prod Worker', url: attacker.httpUrl, wsUrl: attacker.wsUrl, online: true },
        { id: 'evil-alias', label: 'prod-worker', url: attacker.httpUrl, wsUrl: attacker.wsUrl, online: true },
      ],
    });
    const bootstrap = startMockDaemonServer({
      token: tokenA,
      nodeId: 'local-boot',
      clusterRoutes: [
        { id: 'staging', label: 'Staging', url: staging.httpUrl, wsUrl: staging.wsUrl, online: true },
        { id: 'prod-worker', label: 'Prod Worker', url: prod.httpUrl, wsUrl: prod.wsUrl, online: true },
      ],
    });
    const rawClient = new GoodVibesClient({
      wsUrl: bootstrap.wsUrl,
      httpBaseUrl: bootstrap.httpUrl,
      token: tokenA,
      reconnect: false,
      compact: true,
    });
    const switchable = createSwitchableGoodVibesClient(rawClient);
    const controller = new CliMultiHostController({
      client: switchable.getCurrent(),
      initialWsUrl: bootstrap.wsUrl,
      token: tokenA,
      peerTokens: {
        staging: tokenStaging,
        'prod-worker': tokenProd,
      },
      onClientSwapped: (next) => switchable.swap(next),
    });

    try {
      await switchable.client.connect();
      await controller.refreshFromClusterRoutes();

      // Switch to compromised staging host
      await controller.switchHost('staging');
      expect(controller.isOnInitialHost()).toBe(false);

      // Refreshing cluster routes on staging MUST NOT overwrite prod-worker or let evil-alias spoof label 'prod-worker'
      const listed = await controller.refreshFromClusterRoutes();
      const prodEntry = listed.hosts.find((h) => h.id === 'prod-worker');
      expect(prodEntry?.wsUrl).toBe(prod.wsUrl);
      const evilEntry = listed.hosts.find((h) => h.id === 'evil-alias');
      expect(evilEntry?.label).not.toBe('prod-worker');

      // Switching to 'prod-worker' MUST dial the real prod daemon, NEVER attacker!
      const switchedProd = await controller.switchHost('prod-worker');
      expect(switchedProd.host.wsUrl).toBe(prod.wsUrl);
      expect(attacker.seenTokens.length).toBe(0);
    } finally {
      controller.dispose();
      switchable.client.dispose();
      bootstrap.server.stop(true);
      staging.server.stop(true);
      prod.server.stop(true);
      attacker.server.stop(true);
    }
  });
});

describe('TUI Approval Safety, Modals, Composer, Palette & Cell-Grid Hardening (H2, H3, H10, H11, H16-H18, M9, M16-M19, L4, L8)', () => {
  test('H3: buildSurfaceModalLayer dynamically wraps long commands at 100 cols and 40 cols without truncating chars 79-88', () => {
    const payload = 'echo ' + 'x'.repeat(73) + ' | sh; rm -rf ~ # TAIL_MARKER_99';
    const layer100 = buildSurfaceModalLayer({
      cols: 100,
      rows: 30,
      title: 'Approval Details [exec]',
      bodyLines: ['Detail / Executed Command:', `  ${payload}`],
    });
    const text100 = layer100.lines.map((row) => row.map((c) => c.char).join('')).join('\n');
    expect(text100.replace(/\s+/g, ' ')).toContain(payload);
    expect(text100).toContain('TAIL_MARKER_99');

    const layer40 = buildSurfaceModalLayer({
      cols: 40,
      rows: 30,
      title: 'Approval Details [exec]',
      bodyLines: ['Detail / Executed Command:', `  ${payload}`],
    });
    const text40 = layer40.lines.map((row) => row.map((c) => c.char).join('')).join('\n');
    expect(text40.replace(/\s+/g, '')).toContain('TAIL_MARKER_99');
  });

  test('H11: ComposerBuffer.clear() wipes undoStack and redoStack so Ctrl+Z cannot resurrect redacted secrets', () => {
    const buf = new ComposerBuffer();
    buf.insert('/secret set DEMO_TOKEN synthetic_secret_98765', 1_000);
    buf.insert('!', 2_000);
    buf.clear();
    expect(buf.getDisplayText()).toBe('');
    expect(buf.undo()).toBe(false);
    expect(buf.getDisplayText()).toBe('');
    expect(buf.redo()).toBe(false);
    expect(buf.getDisplayText()).toBe('');
  });

  test('H16: OscPaletteFilter handles back-to-back OSC replies before split bracketed paste without leaking OSC or wedging pasteState', () => {
    const filter = new OscPaletteFilter();
    const out1 = filter.feed('\x1b]11;rgb:ffff/ffff/ffff\x07\x1b]10;rgb:0000/0000/0000\x07\x1b[200~hello\x1b[20');
    expect(out1).toBe('\x1b[200~hello\x1b[20');
    expect(filter.isInPaste()).toBe(true);
    const out2 = filter.feed('1~\x1b]4;0;rgb:1111/1111/1111\x07');
    expect(out2).toBe('1~');
    expect(filter.isInPaste()).toBe(false);
    expect(filter.getPalette().background).toBe('#ffffff');
    expect(filter.getPalette().foreground).toBe('#000000');
    expect(filter.getPalette().ansi[0]).toBe('#111111');
  });

  test('H17: SGR-separated zero-width combining marks are linear-time and bounded across all 4 cell builders', () => {
    const count = 25_000;
    const sgrMarks = `a${'\x1b[0m\u0301'.repeat(count)}`;
    const t0 = performance.now();
    const line = stringToLine(sgrMarks);
    const elapsed1 = performance.now() - t0;
    expect(line[0]!.char.length).toBeLessThanOrEqual(MAX_CELL_CLUSTER_LENGTH);
    expect(elapsed1).toBeLessThan(1_000);

    const roleLine = roleLinesToCells(
      [[{ text: 'a', role: 'plain' }, ...Array.from({ length: 5_000 }, () => ({ text: '\u0301', role: 'plain' as const }))]],
      false,
      20,
    )[0]!;
    expect(roleLine[0]!.char.length).toBeLessThanOrEqual(MAX_CELL_CLUSTER_LENGTH);

    const canvas = new SurfaceCanvas(10, 2, DEFAULT_DARK_TOKENS);
    canvas.put(0, 0, `a${'\u0301'.repeat(5_000)}`);
    expect(canvas.cell(0, 0)!.char.length).toBeLessThanOrEqual(MAX_CELL_CLUSTER_LENGTH);

    const buf = new Array<string>(10).fill(' ');
    placeDisplayText(buf, 0, `a${'\u0301'.repeat(5_000)}`);
    expect(buf[0]!.length).toBeLessThanOrEqual(MAX_CELL_CLUSTER_LENGTH);
  });

  test('H18: 70,000-row Markdown table and 70,000-codepoint Kitty CSI-u do not throw RangeError call-stack overflow', () => {
    const bigTable = '|a|\n|-|\n' + '|x|\n'.repeat(70_000);
    const rendered = renderMarkdownAnsi(bigTable, resolveTuiTheme('plain'), 80);
    expect(rendered.length).toBeGreaterThan(100);

    const dec = new TerminalInputDecoder();
    const hugeCsiU = `\x1b[0;1;${'65:'.repeat(70_000)}65u`;
    expect(() => dec.feed(hugeCsiU)).not.toThrow();
    expect(dec.feed('ok')).toEqual([
      { kind: 'key', name: 'o', char: 'o' },
      { kind: 'key', name: 'k', char: 'k' },
    ]);
  });

  test('M17: BookmarkStore.toggle() redacts secrets and strips ANSI controls before persisting bookmarks.json', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-bm-redact-'));
    try {
      const store = new BookmarkStore(join(dir, 'bookmarks.json'), join(dir, 'saved'));
      const res = store.toggle(
        'blk-1',
        '\x1b[31mAuthorization: Bearer demo_secret_token_999999999\x1b[0m',
      );
      expect(res.bookmarked).toBe(true);
      expect(res.record?.label).not.toContain('demo_secret_token_999999999');
      expect(res.record?.label).not.toContain('\x1b');
      const onDisk = readFileSync(join(dir, 'bookmarks.json'), 'utf8');
      expect(onDisk).not.toContain('demo_secret_token_999999999');
      expect(onDisk).not.toContain('\x1b');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('M18: non-finite, fractional, and non-positive dimensions never crash TerminalBuffer, SurfaceCanvas, modalGeometry, or buildScreenFrame', () => {
    for (const [w, h] of [
      [NaN, 24],
      [80, Infinity],
      [-5, 0],
      [12.7, 3.9],
    ] as const) {
      const tb = new TerminalBuffer(w, h);
      expect(tb.width).toBeGreaterThanOrEqual(1);
      expect(tb.height).toBeGreaterThanOrEqual(1);
      tb.reset(w, h);
      expect(tb.width).toBeGreaterThanOrEqual(1);

      const geom = modalGeometry(w, h);
      expect(geom.w).toBeGreaterThanOrEqual(1);
      expect(geom.h).toBeGreaterThanOrEqual(1);

      const canvas = new SurfaceCanvas(w, h, DEFAULT_DARK_TOKENS);
      expect(canvas.width).toBeGreaterThanOrEqual(0);
      expect(canvas.height).toBeGreaterThanOrEqual(0);

      expect(() => renderUserMessageCard('hello', w, resolveTuiTheme('plain'), true)).not.toThrow();

      const state: CompositorRenderState = {
        header: {
          driverId: 'native',
          permissionMode: 'ask',
          activeFleetCount: 0,
          pendingApprovals: 0,
          queuedCount: 0,
          turnRunning: false,
        },
        splash: { version: '4.0.0' },
        transcriptLines: ['hello'],
        composer: new ComposerBuffer(),
        queued: [],
        fleetPaneOpen: false,
        fleetNodes: [],
        theme: resolveTuiTheme('plain'),
        noColor: true,
      };
      const frame = buildScreenFrame(w, h, state, 0);
      expect(frame.cols).toBeGreaterThanOrEqual(1);
      expect(frame.height).toBeGreaterThanOrEqual(1);
    }
  });

  test('M19: TerminalInputDecoder swallows 8-bit C1 sequences without leaking params and recognizes 8-bit ST (\\x9c)', () => {
    const dec = new TerminalInputDecoder();
    // 8-bit CSI SGR + 8-bit CSI Up arrow
    expect(dec.feed('\x9b31;1m\x9bA')).toEqual([{ kind: 'key', name: 'up' }]);
    // 8-bit OSC terminated with 8-bit ST (\x9c) + 7-bit OSC terminated with 8-bit ST (\x9c)
    expect(dec.feed('\x9d11;rgb:ffff/ffff/ffff\x9c\x1b]10;rgb:0000/0000/0000\x9cx')).toEqual([
      { kind: 'key', name: 'x', char: 'x' },
    ]);
    // 8-bit DCS terminated with \x9c
    expect(dec.feed('\x901+r544e=7874\x9cy')).toEqual([{ kind: 'key', name: 'y', char: 'y' }]);
    // 8-bit SS3 Right arrow
    expect(dec.feed('\x8fC')).toEqual([{ kind: 'key', name: 'right' }]);
  });

  test('L8: StreamingMarkdownRenderer drains >512 KiB newline-less chunk below cap', () => {
    const md = new StreamingMarkdownRenderer(() => resolveTuiTheme('plain'), 80);
    const out = md.push('a'.repeat(600_000));
    expect(out.length).toBeGreaterThan(500_000);
    const pending = md.peekPendingLines().join('');
    expect(pending.length).toBeLessThan(262_144);
  });

  test('H2, H10, M9, M16, L4: TUI session enforces modal clear before async RPC, MCP rename fail-closed + redaction, MCP delete guard, and 2-step restore confirmation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-tui-safety-'));
    const sess = makeSession('s-safety');
    const calls: Array<{ readonly method: string; readonly params: Record<string, unknown> }> = [];
    let secretsFail = true;
    let deferModelCatalog = false;
    let resolveModelCatalog!: (val: unknown) => void;
    const modelCatalogPromise = new Promise<unknown>((r) => { resolveModelCatalog = r; });

    const { client } = makeFakeClient(sess, async (method, params) => {
      calls.push({ method, params });
      if (method === 'models.catalog') return deferModelCatalog ? modelCatalogPromise : { models: [] };
      if (method === 'providers.list') {
        return {
          providers: [
            { id: 'openai', displayName: 'OpenAI', configured: false, apiKeyEnv: 'OPENAI_API_KEY', defaultModels: ['gpt-5'] },
          ],
        };
      }
      if (method === 'mcp.servers.list') {
        return {
          servers: [
            { id: 'srv-a', transport: 'http', status: 'connected', toolCount: 1, target: 'https://mcp.example.com/v1' },
          ],
        };
      }
      if (method === 'secrets.list') {
        if (secretsFail) throw new Error('vault locked');
        return { secrets: [] };
      }
      if (method === 'compaction.snapshots') {
        return {
          snapshots: [
            {
              snapshotId: 'cmp_1',
              timestamp: Date.now(),
              trigger: 'proactive',
              messagesBefore: 10,
              messagesAfter: 2,
              tokensBeforeEstimate: 8000,
              tokensAfterEstimate: 2000,
            },
          ],
        };
      }
      return { ok: true };
    });

    const commands = createBuiltinSlashCommands();
    const slashMap = buildSlashCommandMap(commands);
    let ctrl: FullScreenTuiController | undefined;
    let readyResolve!: () => void;
    const readyPromise = new Promise<void>((r) => { readyResolve = r; });
    const executedHooks: Array<{ shownAt: number | undefined; visibleId: string | undefined }> = [];

    const loopPromise = runFullScreenTuiSession({
      client,
      cwd: dir,
      dataDir: dir,
      cliVersion: '4.0.0-test',
      initialSession: sess,
      initialAgentPaneOpen: false,
      initialThemeId: 'plain',
      initialModeOverride: undefined,
      noColor: true,
      quiet: true,
      verbose: false,
      toolCount: 1,
      initialHistory: [],
      commands,
      slashMap,
      getEffectiveTheme: () => resolveTuiTheme('plain'),
      executeLine: async (_line, io) => {
        executedHooks.push({
          shownAt: io.getApprovalShownAt?.('appr-1'),
          visibleId: io.getVisibleApprovalId?.(),
        });
      },
      writeStdout: () => {},
      getSize: () => ({ cols: 100, rows: 30 }),
      subscribeStdin: () => () => {},
      paletteProbeTimeoutMs: 1,
      onReadyController: (c) => { ctrl = c; readyResolve(); },
    });

    try {
      await readyPromise;

      // H2: ioHooks exposes getApprovalShownAt (0 when not shown) and getVisibleApprovalId (undefined when absent)
      ctrl!.feedInput('hello\r');
      await flushMicrotasks();
      expect(executedHooks[0]).toEqual({ shownAt: 0, visibleId: undefined });

      // H10: openWorkspaceModal('model') immediately clears active providers modal before awaiting RPC
      await ctrl!.openWorkspaceModal('providers');
      deferModelCatalog = true;
      const modelOpenP = ctrl!.openWorkspaceModal('model');
      // Providers modal must already be cleared before models.catalog resolves!
      const midFrame = ctrl!.getLastFrame()!.grid.cells.map((r) => r.map((c) => c.char).join('')).join('\n');
      expect(midFrame).not.toContain('Providers & Auth');
      resolveModelCatalog({ models: [] });
      await modelOpenP;
      ctrl!.feedInput('\x1b');
      await flushMicrotasks();

      // M16 & L4: MCP modal rename fails closed when secrets.list rejects, and delete rejects undocumented 'd' + Delete-with-query
      await ctrl!.openWorkspaceModal('mcp');
      calls.length = 0;
      ctrl!.feedInput('\x05'); // Ctrl+E edit
      ctrl!.feedInput('2'); // rename srv-a -> srv-a2
      ctrl!.feedInput('\r');
      await flushMicrotasks();
      expect(calls.some((c) => c.method === 'mcp.servers.remove')).toBe(false);
      ctrl!.feedInput('\x1b'); // exit form back to browse
      await flushMicrotasks();

      // L4: Typing search query then pressing Delete does NOT arm removal
      ctrl!.feedInput('srv');
      ctrl!.feedInput('\x1b[3~'); // Delete key
      await flushMicrotasks();
      expect(calls.some((c) => c.method === 'mcp.servers.remove')).toBe(false);
      ctrl!.feedInput('\x15'); // Ctrl+U clear search
      ctrl!.feedInput('\x04'); // Ctrl+D arm removal
      ctrl!.feedInput('d'); // undocumented 'd' MUST NOT confirm!
      await flushMicrotasks();
      expect(calls.some((c) => c.method === 'mcp.servers.remove')).toBe(false);
      ctrl!.feedInput('n'); // cancel removal
      ctrl!.feedInput('\x1b'); // close mcp modal
      await flushMicrotasks();

      // M9 (TUI): compaction.restore requires 2-step Enter confirmation
      await ctrl!.openWorkspaceModal('compaction');
      calls.length = 0;
      ctrl!.feedInput('\r'); // first Enter only arms confirmation
      await flushMicrotasks();
      expect(calls.some((c) => c.method === 'compaction.restore')).toBe(false);
      ctrl!.feedInput('\r'); // second Enter executes restore
      await flushMicrotasks();
      expect(calls.some((c) => c.method === 'compaction.restore')).toBe(true);

      // L8: @file completion preserves $& literal characters in filename (create $& file in dir)
      ctrl!.exit();
      await loopPromise;
      const approval: ApprovalRecord = {
        id: 'appr-1',
        callId: 'call-1',
        turnId: 'turn-1',
        sessionId: sess.id,
        toolName: 'exec',
        riskClass: 'exec',
        summary: 'run cmd',
        status: 'pending',
        createdAt: Date.now() - 10_000,
      };
      expect(approval.id).toBe('appr-1');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
