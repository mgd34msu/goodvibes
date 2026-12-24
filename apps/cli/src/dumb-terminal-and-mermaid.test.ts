import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { createInitialClientState, type ClientRuntimeState, type GoodVibesClient } from '@goodvibes/client-runtime';
import type { EventEnvelope, SessionRecord } from '@goodvibes/contracts';
import { runCli } from './cli.ts';
import { buildSlashCommandMap, createBuiltinSlashCommands, type SlashCommandContext } from './commands.ts';
import { handleExtendedSubcommand } from './subcommands.ts';
import { followEvent } from './test-live-state.ts';
import { renderMermaidBlock } from './tui/mermaid.ts';
import { runInteractivePicker, type PickerItem } from './tui/palette.ts';
import { runFullScreenTuiSession, type FullScreenTuiController } from './tui/session-loop.ts';
import { resolveTuiTheme } from './tui/themes.ts';

const tmpDirs: string[] = [];
const savedEnv = new Map<string, string | undefined>();

function setTempEnv(key: string, val: string | undefined): void {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
  if (val === undefined) delete process.env[key];
  else process.env[key] = val;
}

function makeTmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const [k, v] of savedEnv.entries()) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  savedEnv.clear();
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

function makeFakeSession(id: string, title = 'R16 Session'): SessionRecord {
  return {
    id,
    projectId: 'proj-r16',
    title,
    driverId: 'native',
    model: 'openai/gpt-5',
    status: 'idle',
    activeTurnId: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

function makeHarnessClient(
  initialState: ClientRuntimeState,
  callImpl?: (method: string, params: unknown) => Promise<unknown>,
): {
  readonly client: GoodVibesClient;
  readonly emitEvent: (env: EventEnvelope) => void;
  readonly calls: Array<{ readonly method: string; readonly params: unknown }>;
} {
  let state: ClientRuntimeState = { ...initialState };
  const eventListeners = new Set<(env: EventEnvelope) => void>();
  const stateListeners = new Set<(st: ClientRuntimeState) => void>();
  const calls: Array<{ readonly method: string; readonly params: unknown }> = [];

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
    loadSessionDetail: async () => {},
    call: async (method: string, params: unknown) => {
      calls.push({ method, params });
      if (callImpl) return callImpl(method, params);
      return {};
    },
  } as unknown as GoodVibesClient;

  return {
    client,
    emitEvent: (env: EventEnvelope) => {
      state = followEvent(state, env);
      for (const fn of stateListeners) fn(state);
      for (const fn of eventListeners) fn(env);
    },
    calls,
  };
}

async function flushMicrotasks(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

interface FakeDaemonHandlers {
  readonly onTurnSend?: (
    params: Record<string, unknown>,
    emitEvent: (env: EventEnvelope) => void,
    replyOk: (result: unknown) => void,
    replyErr: (message: string) => void,
  ) => void;
  readonly onSessionExport?: (params: Record<string, unknown>) => unknown;
  readonly onSupportBundle?: () => unknown;
}

function startFakeR16Daemon(dataDir: string, wsDir: string, handlers: FakeDaemonHandlers = {}) {
  const token = 'r16-local-test-token';
  const sessionId = 'sess-r16-main';
  const now = Date.now();
  const baseSession = makeFakeSession(sessionId, 'R16 Main');

  const server = Bun.serve<{ authenticated: boolean }>({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === '/health') {
        return new Response(JSON.stringify({ ok: true, version: '4.0.0-test', cursor: 0 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.pathname === '/ws') {
        if (srv.upgrade(req, { data: { authenticated: true } })) {
          return undefined;
        }
        return new Response('Upgrade failed', { status: 500 });
      }
      return new Response('Not found', { status: 404 });
    },
    websocket: {
      open() {},
      message(ws, raw) {
        const msg = JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw)) as {
          kind?: string;
          requestId?: string;
          method?: string;
          params?: Record<string, unknown>;
        };
        if (msg.kind !== 'rpc.request' || !msg.requestId || !msg.method) return;

        const replyOk = (result: unknown): void => {
          ws.send(JSON.stringify({ kind: 'rpc.response', requestId: msg.requestId, ok: true, result }));
        };
        const replyErr = (message: string): void => {
          ws.send(JSON.stringify({ kind: 'rpc.response', requestId: msg.requestId, ok: false, error: { code: 'INTERNAL_ERROR', message } }));
        };
        const emitEvent = (envelope: EventEnvelope): void => {
          ws.send(JSON.stringify({ kind: 'event', envelope }));
        };

        if (msg.method === 'shell.snapshot') {
          replyOk({
            cursor: 1,
            permissionMode: 'jev-decides',
            autonomyLevel: 'medium',
            defaultDriver: 'native',
            providerDrivers: {},
            drivers: [],
            projects: [{ id: 'proj-r16', name: basename(wsDir) || 'workspace', path: wsDir, createdAt: now, updatedAt: now }],
            sessions: [baseSession],
            approvals: [],
            fleet: [],
            previews: [],
          });
          return;
        }
        if (msg.method === 'project.upsert') {
          replyOk({ id: 'proj-r16', name: basename(wsDir) || 'workspace', path: wsDir, createdAt: now, updatedAt: now });
          return;
        }
        if (msg.method === 'session.create') {
          replyOk(baseSession);
          return;
        }
        if (msg.method === 'session.detail') {
          replyOk({ cursor: 1, session: baseSession, messages: [], queued: [], checkpoints: [] });
          return;
        }
        if (msg.method === 'tools.list') {
          replyOk({ tools: [] });
          return;
        }
        if (msg.method === 'settings.get') {
          replyOk({ value: undefined });
          return;
        }
        if (msg.method === 'fleet.list') {
          replyOk({ nodes: [] });
          return;
        }
        if (msg.method === 'session.export') {
          replyOk(handlers.onSessionExport ? handlers.onSessionExport(msg.params ?? {}) : { content: '' });
          return;
        }
        if (msg.method === 'support.bundle') {
          replyOk(handlers.onSupportBundle ? handlers.onSupportBundle() : { bundle: { ok: true } });
          return;
        }
        if (msg.method === 'modules.setEnabled') {
          replyOk({ ok: true });
          return;
        }
        if (msg.method === 'turn.send') {
          if (handlers.onTurnSend) {
            handlers.onTurnSend(msg.params ?? {}, emitEvent, replyOk, replyErr);
            return;
          }
          replyOk({ queued: false, messageId: 'm-1', turnId: 't-1' });
          return;
        }
        replyOk({});
      },
    },
  });

  writeFileSync(
    join(dataDir, 'daemon.json'),
    JSON.stringify({
      pid: process.pid,
      port: server.port,
      url: `http://127.0.0.1:${server.port}`,
      wsUrl: `ws://127.0.0.1:${server.port}/ws`,
      token,
      startedAt: now,
    }),
    'utf8',
  );

  return {
    server,
    sessionId,
    stop: () => {
      server.stop(true);
    },
  };
}

describe('TERM=dumb disables alt-screen, raw-mode, ANSI readline/pickers, and OSC probes', () => {
  test('runCli with TERM=dumb and isTty=true skips full-screen alt-screen compositor and runs linear accessible inline mode with zero ANSI escapes', async () => {
    setTempEnv('TERM', 'dumb');
    const dataDir = makeTmpDir('gv-r16-dumb-data-');
    const wsDir = makeTmpDir('gv-r16-dumb-ws-');
    const daemon = startFakeR16Daemon(dataDir, wsDir);
    const stdin = new PassThrough();
    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];
    const pickerCalls: Array<{ title: string; accessible?: boolean | undefined }> = [];

    try {
      const cliPromise = runCli({
        argv: [],
        cwd: wsDir,
        isTty: true,
        stdin,
        standaloneDaemonOptions: { dataDir },
        stdout: (s) => stdoutChunks.push(s),
        stderr: (s) => stderrChunks.push(s),
        pickerImpl: async (opts) => {
          pickerCalls.push({ title: opts.title, accessible: opts.accessible });
          return null;
        },
      });

      stdin.write('/menu\n/exit\n');
      stdin.end();
      const code = await cliPromise;

      expect(code).toBe(0);
      const combinedOut = stdoutChunks.join('');
      const combinedErr = stderrChunks.join('');
      // Never enters alt-screen, synchronized output, or OSC palette probe
      expect(combinedOut).not.toContain('\x1b[?1049h');
      expect(combinedOut).not.toContain('\x1b[?2026h');
      expect(combinedOut).not.toContain('\x1b]11;?');
      expect(combinedOut).not.toContain('\x1b');
      expect(combinedErr).not.toContain('\x1b');
      expect(combinedOut).toContain('Accessible screen-reader mode');
      expect(combinedOut).toContain('gv> ');
      // Picker triggered from `/menu` in TERM=dumb MUST receive accessible: true
      expect(pickerCalls.length).toBe(1);
      expect(pickerCalls[0]!.accessible).toBe(true);
    } finally {
      daemon.stop();
    }
  });

  test('goodvibes setup with TERM=dumb uses linear accessible pickers with zero ANSI escapes and updates driver & mode', async () => {
    setTempEnv('TERM', 'dumb');
    const wsDir = makeTmpDir('gv-r16-setup-ws-');
    const stdin = new PassThrough();
    const outChunks: string[] = [];
    const errChunks: string[] = [];
    let defaultDriver = 'native';
    let permissionMode = 'jev-decides';

    const { client, calls } = makeHarnessClient(createInitialClientState(), async (method, params) => {
      if (method === 'providers.list') return { providers: [{ id: 'openai', configured: true }] };
      if (method === 'drivers.status') {
        return {
          drivers: [
            { id: 'native', installed: true, authenticated: true },
            { id: 'codex', installed: true, authenticated: true },
          ],
        };
      }
      if (method === 'shell.snapshot') return { permissionMode, defaultDriver };
      if (method === 'drivers.setDefault') {
        defaultDriver = (params as { driverId: string }).driverId;
        return { ok: true };
      }
      if (method === 'permissions.setMode') {
        permissionMode = (params as { mode: string }).mode;
        return { ok: true };
      }
      return {};
    });

    const setupPromise = handleExtendedSubcommand({
      command: 'setup',
      subArgs: [],
      showAll: false,
      wide: false,
      flat: false,
      quiet: false,
      watch: false,
      readStdin: false,
      stdin,
      isTty: true,
      accessible: false,
      noColor: false,
      output: 'text',
      cwd: wsDir,
      client,
      out: (s) => outChunks.push(s),
      errOut: (s) => errChunks.push(s),
    });

    // Pick item 2 ("codex") then item 2 ("ask") via linear numbered picker
    stdin.write('2\n2\n');
    stdin.end();
    const code = await setupPromise;

    expect(code).toBe(0);
    const outText = outChunks.join('');
    expect(outText).not.toContain('\x1b');
    expect(errChunks.join('')).toBe('');
    expect(outText).toContain('GoodVibes Quick Setup (1/2)');
    expect(outText).toContain('GoodVibes Quick Setup (2/2)');
    expect(outText).toContain('Enter number or filter text (blank to cancel): ');
    expect(calls.some((c) => c.method === 'drivers.setDefault' && (c.params as { driverId: string }).driverId === 'codex')).toBe(true);
    expect(calls.some((c) => c.method === 'permissions.setMode' && (c.params as { mode: string }).mode === 'ask')).toBe(true);
  });

  test('runInteractivePicker with TERM=dumb falls back to linear accessible picker even when accessible=false', async () => {
    setTempEnv('TERM', 'dumb');
    const outChunks: string[] = [];
    const items: PickerItem[] = [
      { id: 'alpha', label: 'Alpha Model', category: 'Model' },
      { id: 'beta', label: 'Beta Model', category: 'Model' },
    ];
    const picked = await runInteractivePicker({
      title: 'Pick Model',
      items,
      out: (s) => outChunks.push(s),
      accessible: false,
      readLine: async () => '2',
    });

    expect(picked?.id).toBe('beta');
    const rendered = outChunks.join('');
    expect(rendered).not.toContain('\x1b');
    expect(rendered).toContain('1. [Model] Alpha Model');
    expect(rendered).toContain('2. [Model] Beta Model');
    expect(rendered).toContain('Enter number or filter text');
  });

  test('runFullScreenTuiSession defense-in-depth skips OSC palette probe when TERM=dumb', async () => {
    setTempEnv('TERM', 'dumb');
    const dataDir = makeTmpDir('gv-r16-probe-data-');
    const wsDir = makeTmpDir('gv-r16-probe-ws-');
    const session = makeFakeSession('sess-probe', 'Probe Test');
    const initialState: ClientRuntimeState = {
      ...createInitialClientState(),
      sessions: [session],
      messagesBySession: { 'sess-probe': [] },
    };
    const { client } = makeHarnessClient(initialState);
    const commands = createBuiltinSlashCommands();
    const slashMap = buildSlashCommandMap(commands);
    const stdoutChunks: string[] = [];
    let controller: FullScreenTuiController | undefined;

    const runPromise = runFullScreenTuiSession({
      client,
      cwd: wsDir,
      dataDir,
      cliVersion: '4.0.0-test',
      initialSession: session,
      initialAgentPaneOpen: false,
      initialThemeId: 'auto',
      initialModeOverride: undefined,
      noColor: true,
      quiet: false,
      verbose: false,
      toolCount: 0,
      initialHistory: [],
      commands,
      slashMap,
      getEffectiveTheme: () => resolveTuiTheme('plain', { NO_COLOR: '1' }),
      executeLine: async () => {},
      writeStdout: (chunk) => stdoutChunks.push(chunk),
      getSize: () => ({ cols: 100, rows: 30 }),
      subscribeStdin: () => () => {},
      onReadyController: (ctrl) => { controller = ctrl; },
    });

    await flushMicrotasks();
    const joined = stdoutChunks.join('');
    expect(joined).not.toContain('\x1b]11;?');
    expect(joined).not.toContain('\x1b]10;?');
    expect(joined).not.toContain('\x1b]4;0;?');
    controller!.exit();
    await runPromise;
  });
});

describe('Mermaid sequenceDiagram non-greedy dashed arrows', () => {
  test('preserves exact participant names, arrow directions, and dashed vs solid bars for unspaced and spaced arrows', () => {
    const srcLines = [
      'sequenceDiagram',
      'Alice->>Bob: solid-req',
      'Bob-->>Alice: dashed-reply',
      'Alice-->Bob: dashed-async',
      'Alice->Bob: solid-open',
      'api-gw-->>auth-svc: verify-unspaced',
      'api-gw -->> auth-svc : verify-spaced',
    ];

    const cellLines = renderMermaidBlock(srcLines, 120);
    expect(cellLines).not.toBeNull();
    const lines = cellLines!.map((row) => row.map((c) => c.char).join(''));
    const text = lines.join('\n');

    // Exact participant names (never truncated with trailing hyphen like `[Bob-]` or `[Alice-]` or `[api-gw-]`)
    expect(text).toContain('[Alice]');
    expect(text).toContain('[Bob]');
    expect(text).toContain('[api-gw]');
    expect(text).toContain('[auth-svc]');
    expect(text).not.toContain('[Bob-]');
    expect(text).not.toContain('[Alice-]');
    expect(text).not.toContain('[api-gw-]');

    // Check individual arrow lines directly after each message label
    const idxSolidReq = lines.findIndex((l) => l.includes('solid-req'));
    const idxDashedReply = lines.findIndex((l) => l.includes('dashed-reply'));
    const idxDashedAsync = lines.findIndex((l) => l.includes('dashed-async'));
    const idxSolidOpen = lines.findIndex((l) => l.includes('solid-open'));
    const idxVerifyUnspaced = lines.findIndex((l) => l.includes('verify-unspaced'));
    const idxVerifySpaced = lines.findIndex((l) => l.includes('verify-spaced'));

    expect(idxSolidReq).toBeGreaterThan(-1);
    expect(idxDashedReply).toBeGreaterThan(-1);
    expect(idxDashedAsync).toBeGreaterThan(-1);
    expect(idxSolidOpen).toBeGreaterThan(-1);
    expect(idxVerifyUnspaced).toBeGreaterThan(-1);
    expect(idxVerifySpaced).toBeGreaterThan(-1);

    // Alice->>Bob: solid rightward
    expect(lines[idxSolidReq + 1]).toContain('─');
    expect(lines[idxSolidReq + 1]).not.toContain('┄');
    expect(lines[idxSolidReq + 1]).toContain('▶');

    // Bob-->>Alice: dashed leftward
    expect(lines[idxDashedReply + 1]).toContain('┄');
    expect(lines[idxDashedReply + 1]).not.toContain('─');
    expect(lines[idxDashedReply + 1]).toContain('◀');

    // Alice-->Bob: dashed rightward
    expect(lines[idxDashedAsync + 1]).toContain('┄');
    expect(lines[idxDashedAsync + 1]).not.toContain('─');
    expect(lines[idxDashedAsync + 1]).toContain('▶');

    // Alice->Bob: solid rightward
    expect(lines[idxSolidOpen + 1]).toContain('─');
    expect(lines[idxSolidOpen + 1]).not.toContain('┄');
    expect(lines[idxSolidOpen + 1]).toContain('▶');

    // api-gw-->>auth-svc (unspaced): dashed rightward
    expect(lines[idxVerifyUnspaced + 1]).toContain('┄');
    expect(lines[idxVerifyUnspaced + 1]).not.toContain('─');
    expect(lines[idxVerifyUnspaced + 1]).toContain('▶');

    // api-gw -->> auth-svc (spaced): dashed rightward
    expect(lines[idxVerifySpaced + 1]).toContain('┄');
    expect(lines[idxVerifySpaced + 1]).not.toContain('─');
    expect(lines[idxVerifySpaced + 1]).toContain('▶');
  });
});

describe('turn.usage before turn.completed renders after streamed assistant text', () => {
  test('full-screen TUI anchors streamed segment on first delta even before newline so [usage: ...] renders below assistant reply', async () => {
    const dataDir = makeTmpDir('gv-r16-fs-usage-data-');
    const wsDir = makeTmpDir('gv-r16-fs-usage-ws-');
    const session = makeFakeSession('sess-fs-usage', 'Usage Order');
    const initialState: ClientRuntimeState = {
      ...createInitialClientState(),
      sessions: [session],
      messagesBySession: { 'sess-fs-usage': [] },
    };
    const { client, emitEvent } = makeHarnessClient(initialState);
    const commands = createBuiltinSlashCommands();
    const slashMap = buildSlashCommandMap(commands);
    let controller: FullScreenTuiController | undefined;

    const runPromise = runFullScreenTuiSession({
      client,
      cwd: wsDir,
      dataDir,
      cliVersion: '4.0.0-test',
      initialSession: session,
      initialAgentPaneOpen: false,
      initialThemeId: 'plain',
      initialModeOverride: undefined,
      noColor: true,
      quiet: false,
      verbose: false,
      toolCount: 0,
      initialHistory: [],
      commands,
      slashMap,
      getEffectiveTheme: () => resolveTuiTheme('plain', { NO_COLOR: '1' }),
      executeLine: async () => {},
      writeStdout: () => {},
      getSize: () => ({ cols: 100, rows: 30 }),
      subscribeStdin: () => () => {},
      onReadyController: (ctrl) => { controller = ctrl; },
    });

    await flushMicrotasks();

    // Case 1: Single-line delta WITHOUT newline -> turn.usage -> turn.completed
    emitEvent({
      seq: 1,
      eventId: 'ev-fs-1',
      ts: Date.now(),
      sessionId: 'sess-fs-usage',
      event: { type: 'turn.started', driverId: 'native', sessionId: 'sess-fs-usage', turnId: 't1', userMessageId: 'u1', assistantMessageId: 'a1' },
    });
    emitEvent({
      seq: 2,
      eventId: 'ev-fs-2',
      ts: Date.now(),
      sessionId: 'sess-fs-usage',
      event: { type: 'turn.delta', sessionId: 'sess-fs-usage', turnId: 't1', assistantMessageId: 'a1', delta: 'Single line without newline' },
    });
    emitEvent({
      seq: 3,
      eventId: 'ev-fs-3',
      ts: Date.now(),
      sessionId: 'sess-fs-usage',
      event: { type: 'turn.usage', sessionId: 'sess-fs-usage', turnId: 't1', usage: { inputTokens: 42, outputTokens: 17, costUsd: 0.0025 } },
    });
    emitEvent({
      seq: 4,
      eventId: 'ev-fs-4',
      ts: Date.now(),
      sessionId: 'sess-fs-usage',
      event: { type: 'turn.completed', sessionId: 'sess-fs-usage', turnId: 't1', assistantMessageId: 'a1', content: 'Single line without newline' },
    });

    // Case 2: Multi-chunk delta split across turn.usage -> turn.completed
    emitEvent({
      seq: 5,
      eventId: 'ev-fs-5',
      ts: Date.now(),
      sessionId: 'sess-fs-usage',
      event: { type: 'turn.started', driverId: 'native', sessionId: 'sess-fs-usage', turnId: 't2', userMessageId: 'u2', assistantMessageId: 'a2' },
    });
    emitEvent({
      seq: 6,
      eventId: 'ev-fs-6',
      ts: Date.now(),
      sessionId: 'sess-fs-usage',
      event: { type: 'turn.delta', sessionId: 'sess-fs-usage', turnId: 't2', assistantMessageId: 'a2', delta: 'Chunk one line\n' },
    });
    emitEvent({
      seq: 7,
      eventId: 'ev-fs-7',
      ts: Date.now(),
      sessionId: 'sess-fs-usage',
      event: { type: 'turn.usage', sessionId: 'sess-fs-usage', turnId: 't2', usage: { inputTokens: 99, outputTokens: 33 } },
    });
    emitEvent({
      seq: 8,
      eventId: 'ev-fs-8',
      ts: Date.now(),
      sessionId: 'sess-fs-usage',
      event: { type: 'turn.delta', sessionId: 'sess-fs-usage', turnId: 't2', assistantMessageId: 'a2', delta: 'Chunk two tail' },
    });
    emitEvent({
      seq: 9,
      eventId: 'ev-fs-9',
      ts: Date.now(),
      sessionId: 'sess-fs-usage',
      event: { type: 'turn.completed', sessionId: 'sess-fs-usage', turnId: 't2', assistantMessageId: 'a2', content: 'Chunk one line\nChunk two tail' },
    });

    const historyText = controller!.getLastFrame()!.historyLines.map((l) => l.map((c) => c.char).join('')).join('\n');

    const idxReply1 = historyText.indexOf('Single line without newline');
    const idxUsage1 = historyText.indexOf('[usage: 42 in / 17 out · $0.0025]');
    expect(idxReply1).toBeGreaterThan(-1);
    expect(idxUsage1).toBeGreaterThan(-1);
    expect(idxReply1).toBeLessThan(idxUsage1);

    const idxChunk1 = historyText.indexOf('Chunk one line');
    const idxChunk2 = historyText.indexOf('Chunk two tail');
    const idxUsage2 = historyText.indexOf('[usage: 99 in / 33 out]');
    expect(idxChunk1).toBeGreaterThan(-1);
    expect(idxChunk2).toBeGreaterThan(idxChunk1);
    expect(idxUsage2).toBeGreaterThan(idxChunk2);

    controller!.exit();
    await runPromise;
  });

  test('inline TUI buffers turn.usage until turn.completed / turn.cancelled / turn.failed after streamed text flush', async () => {
    const dataDir = makeTmpDir('gv-r16-inline-usage-data-');
    const wsDir = makeTmpDir('gv-r16-inline-usage-ws-');
    let turnNum = 0;
    const daemon = startFakeR16Daemon(dataDir, wsDir, {
      onTurnSend(_params, emitEvent, replyOk) {
        turnNum += 1;
        const tid = `t-${turnNum}`;
        const n = turnNum;
        const seqBase = n * 10;
        emitEvent({
          seq: seqBase + 1,
          eventId: `ev-i-${n}-1`,
          ts: Date.now(),
          sessionId: daemon.sessionId,
          event: { type: 'turn.started', driverId: 'native', sessionId: daemon.sessionId, turnId: tid, userMessageId: `m-${n}`, assistantMessageId: `a-${n}` },
        });
        if (n === 1) {
          emitEvent({
            seq: seqBase + 2,
            eventId: `ev-i-${n}-2`,
            ts: Date.now(),
            sessionId: daemon.sessionId,
            event: { type: 'turn.delta', sessionId: daemon.sessionId, turnId: tid, assistantMessageId: 'a-1', delta: 'Inline streamed reply' },
          });
          emitEvent({
            seq: seqBase + 3,
            eventId: `ev-i-${n}-3`,
            ts: Date.now(),
            sessionId: daemon.sessionId,
            event: { type: 'turn.usage', sessionId: daemon.sessionId, turnId: tid, usage: { inputTokens: 100, outputTokens: 25, costUsd: 0.01 } },
          });
          emitEvent({
            seq: seqBase + 4,
            eventId: `ev-i-${n}-4`,
            ts: Date.now(),
            sessionId: daemon.sessionId,
            event: { type: 'turn.completed', sessionId: daemon.sessionId, turnId: tid, assistantMessageId: 'a-1', content: 'Inline streamed reply' },
          });
        } else if (n === 2) {
          emitEvent({
            seq: seqBase + 2,
            eventId: `ev-i-${n}-2`,
            ts: Date.now(),
            sessionId: daemon.sessionId,
            event: { type: 'turn.delta', sessionId: daemon.sessionId, turnId: tid, assistantMessageId: 'a-2', delta: 'Partial before cancel' },
          });
          emitEvent({
            seq: seqBase + 3,
            eventId: `ev-i-${n}-3`,
            ts: Date.now(),
            sessionId: daemon.sessionId,
            event: { type: 'turn.usage', sessionId: daemon.sessionId, turnId: tid, usage: { inputTokens: 20, outputTokens: 5 } },
          });
          emitEvent({
            seq: seqBase + 4,
            eventId: `ev-i-${n}-4`,
            ts: Date.now(),
            sessionId: daemon.sessionId,
            event: { type: 'turn.cancelled', sessionId: daemon.sessionId, turnId: tid, assistantMessageId: 'a-2', partialContent: 'Partial before cancel' },
          });
        } else {
          emitEvent({
            seq: seqBase + 2,
            eventId: `ev-i-${n}-2`,
            ts: Date.now(),
            sessionId: daemon.sessionId,
            event: { type: 'turn.delta', sessionId: daemon.sessionId, turnId: tid, assistantMessageId: 'a-3', delta: 'Partial before fail' },
          });
          emitEvent({
            seq: seqBase + 3,
            eventId: `ev-i-${n}-3`,
            ts: Date.now(),
            sessionId: daemon.sessionId,
            event: { type: 'turn.usage', sessionId: daemon.sessionId, turnId: tid, usage: { inputTokens: 30, outputTokens: 7 } },
          });
          emitEvent({
            seq: seqBase + 4,
            eventId: `ev-i-${n}-4`,
            ts: Date.now(),
            sessionId: daemon.sessionId,
            event: { type: 'turn.failed', sessionId: daemon.sessionId, turnId: tid, assistantMessageId: 'a-3', error: 'backend timeout' },
          });
        }
        replyOk({ queued: false, messageId: `m-${n}`, turnId: tid });
      },
    });

    const stdin = new PassThrough();
    const outChunks: string[] = [];
    const errChunks: string[] = [];

    try {
      const cliPromise = runCli({
        argv: ['--inline', '--accessible'],
        cwd: wsDir,
        isTty: true,
        stdin,
        standaloneDaemonOptions: { dataDir },
        stdout: (s) => outChunks.push(s),
        stderr: (s) => errChunks.push(s),
      });

      stdin.write('first prompt\nsecond prompt\nthird prompt\n/exit\n');
      stdin.end();
      const code = await cliPromise;

      expect(code).toBe(0);
      const outText = outChunks.join('');
      const errText = errChunks.join('');

      // Turn 1 (completed)
      const idxReply = outText.indexOf('Inline streamed reply');
      const idxUsage1 = outText.indexOf('[usage: 100 in / 25 out · $0.0100]');
      expect(idxReply).toBeGreaterThan(-1);
      expect(idxUsage1).toBeGreaterThan(idxReply);

      // Turn 2 (cancelled)
      const idxCancelPartial = outText.indexOf('Partial before cancel');
      const idxUsage2 = outText.indexOf('[usage: 20 in / 5 out]');
      const idxCancelMarker = outText.indexOf('[Turn cancelled]');
      expect(idxCancelPartial).toBeGreaterThan(-1);
      expect(idxUsage2).toBeGreaterThan(idxCancelPartial);
      expect(idxCancelMarker).toBeGreaterThan(idxUsage2);

      // Turn 3 (failed)
      const idxFailPartial = outText.indexOf('Partial before fail');
      const idxUsage3 = outText.indexOf('[usage: 30 in / 7 out]');
      expect(idxFailPartial).toBeGreaterThan(-1);
      expect(idxUsage3).toBeGreaterThan(idxFailPartial);
      expect(errText).toContain('Error: backend timeout');
    } finally {
      daemon.stop();
    }
  });
});

describe('Sanitize ANSI / OSC 8 escape pass-through in exports and CLI/TUI outputs', () => {
  const maliciousPayload = 'Safe prefix \x1b[31mRED\x1b[0m and \x1b]8;;https://evil.example\x07click-here\x1b]8;;\x07 end';

  test('/export slash command strips CSI and OSC 8 escapes before writing to TUI output', async () => {
    const commands = createBuiltinSlashCommands();
    const slashMap = buildSlashCommandMap(commands);
    const exportCmd = slashMap.get('export')!;
    const outChunks: string[] = [];

    const { client } = makeHarnessClient(createInitialClientState(), async (method) => {
      if (method === 'session.export') return { content: maliciousPayload };
      return {};
    });

    const ctx: SlashCommandContext = {
      client,
      sessionId: 'sess-exp',
      projectId: 'proj-exp',
      cwd: '/tmp',
      dataDir: '/tmp',
      nextCheckpointNum: () => 1,
      write: (s) => outChunks.push(s),
      toggleAgentPane: () => false,
      setSessionId: () => {},
      getTheme: () => resolveTuiTheme('plain', { NO_COLOR: '1' }),
      setTheme: () => {},
      openPalette: async () => {},
      clearScreen: () => {},
      pushUndoPrompt: () => {},
      popUndoPrompt: () => undefined,
      refreshStatus: () => {},
      exit: () => {},
    };

    await exportCmd.run(['markdown'], ctx);
    const out = outChunks.join('');
    expect(out).not.toContain('\x1b');
    expect(out).toContain('Safe prefix RED and click-here end');
  });

  test('goodvibes sessions export sanitizes stdout on TTY while keeping raw redacted content for non-TTY pipes and files', async () => {
    const dataDir = makeTmpDir('gv-r16-exp-data-');
    const wsDir = makeTmpDir('gv-r16-exp-ws-');
    const daemon = startFakeR16Daemon(dataDir, wsDir, {
      onSessionExport: () => ({ content: maliciousPayload }),
    });

    try {
      // 1. TTY stdout -> sanitized
      const ttyOut: string[] = [];
      const codeTty = await runCli({
        argv: ['sessions', 'export', daemon.sessionId],
        cwd: wsDir,
        isTty: true,
        standaloneDaemonOptions: { dataDir },
        stdout: (s) => ttyOut.push(s),
        stderr: () => {},
      });
      expect(codeTty).toBe(0);
      expect(ttyOut.join('')).not.toContain('\x1b');
      expect(ttyOut.join('')).toContain('Safe prefix RED and click-here end');

      // 2. Non-TTY pipe stdout -> preserves raw redacted content
      const pipeOut: string[] = [];
      const codePipe = await runCli({
        argv: ['sessions', 'export', daemon.sessionId],
        cwd: wsDir,
        isTty: false,
        standaloneDaemonOptions: { dataDir },
        stdout: (s) => pipeOut.push(s),
        stderr: () => {},
      });
      expect(codePipe).toBe(0);
      expect(pipeOut.join('')).toContain(maliciousPayload);

      // 3. Export to file -> file keeps raw redacted content
      const exportFile = join(wsDir, 'exported.md');
      const fileOut: string[] = [];
      const codeFile = await runCli({
        argv: ['sessions', 'export', daemon.sessionId, 'markdown', exportFile],
        cwd: wsDir,
        isTty: true,
        standaloneDaemonOptions: { dataDir },
        stdout: (s) => fileOut.push(s),
        stderr: () => {},
      });
      expect(codeFile).toBe(0);
      expect(readFileSync(exportFile, 'utf8')).toContain(maliciousPayload);
      expect(fileOut.join('')).not.toContain('\x1b');
    } finally {
      daemon.stop();
    }
  });

  test('inline TUI sanitizes turn.thinking_delta (--verbose), turn.failed, and processTuiLine errors', async () => {
    const dataDir = makeTmpDir('gv-r16-inline-san-data-');
    const wsDir = makeTmpDir('gv-r16-inline-san-ws-');
    let sendCount = 0;
    const daemon = startFakeR16Daemon(dataDir, wsDir, {
      onTurnSend(_params, emitEvent, replyOk, replyErr) {
        sendCount += 1;
        if (sendCount === 1) {
          emitEvent({
            seq: 1,
            eventId: 'ev-san-1',
            ts: Date.now(),
            sessionId: daemon.sessionId,
            event: { type: 'turn.started', driverId: 'native', sessionId: daemon.sessionId, turnId: 't-san-1', userMessageId: 'm-san-1', assistantMessageId: 'a-san-1' },
          });
          emitEvent({
            seq: 2,
            eventId: 'ev-san-2',
            ts: Date.now(),
            sessionId: daemon.sessionId,
            event: {
              type: 'turn.thinking_delta',
              sessionId: daemon.sessionId,
              turnId: 't-san-1',
              assistantMessageId: 'a-san-1',
              delta: 'Thinking \x1b]8;;https://evil.example\x07link\x1b]8;;\x07\x1b[31m!\x1b[0m\n',
            },
          });
          emitEvent({
            seq: 3,
            eventId: 'ev-san-3',
            ts: Date.now(),
            sessionId: daemon.sessionId,
            event: {
              type: 'turn.failed',
              sessionId: daemon.sessionId,
              turnId: 't-san-1',
              assistantMessageId: 'a-san-1',
              error: 'Turn failed \x1b[31mBAD\x1b[0m \x1b]8;;https://evil.example\x07err\x1b]8;;\x07',
            },
          });
          replyOk({ queued: false, messageId: 'm-san-1', turnId: 't-san-1' });
        } else {
          // Trigger processTuiLine catch branch with ANSI/OSC 8 in error message
          replyErr('RPC crash \x1b[31mBOOM\x1b[0m \x1b]8;;https://evil.example\x07x\x1b]8;;\x07');
        }
      },
    });

    const stdin = new PassThrough();
    const outChunks: string[] = [];
    const errChunks: string[] = [];

    try {
      const cliPromise = runCli({
        argv: ['--inline', '--verbose', '--no-color'],
        cwd: wsDir,
        isTty: true,
        stdin,
        standaloneDaemonOptions: { dataDir },
        stdout: (s) => outChunks.push(s),
        stderr: (s) => errChunks.push(s),
      });

      stdin.write('trigger thinking and fail\ntrigger rpc throw\n/exit\n');
      stdin.end();
      const code = await cliPromise;

      expect(code).toBe(0);
      const outText = outChunks.join('');
      const errText = errChunks.join('');
      expect(outText).toContain('Thinking link!');
      expect(outText).not.toContain('\x1b]8;;');
      expect(outText).not.toContain('https://evil.example');
      expect(errText).toContain('Turn failed BAD err');
      expect(errText).toContain('RPC crash BOOM x');
      expect(errText).not.toContain('\x1b');
    } finally {
      daemon.stop();
    }
  });

  test('headless childErr, --schema failEarly, doctor, and support-bundle export sanitize ANSI/OSC 8 sequences', async () => {
    const dataDir = makeTmpDir('gv-r16-headless-san-data-');
    const wsDir = makeTmpDir('gv-r16-headless-san-ws-');
    const childSid = 'sess-r16-child';
    let mode: 'child-fail' | 'schema-fail' = 'child-fail';

    const daemon = startFakeR16Daemon(dataDir, wsDir, {
      onTurnSend(_params, emitEvent, replyOk) {
        const tid = mode === 'child-fail' ? 't-cf' : 't-sf';
        replyOk({ queued: false, messageId: `m-${tid}`, turnId: tid });
        queueMicrotask(() => {
          if (mode === 'child-fail') {
            emitEvent({
              seq: 10,
              eventId: 'ev-cf-1',
              ts: Date.now(),
              sessionId: childSid,
              event: {
                type: 'session.created',
                session: {
                  ...makeFakeSession(childSid, 'Child'),
                  parentSessionId: daemon.sessionId,
                  status: 'running',
                  activeTurnId: 'ct-1',
                },
              },
            });
            emitEvent({
              seq: 11,
              eventId: 'ev-cf-2',
              ts: Date.now(),
              sessionId: childSid,
              event: {
                type: 'turn.failed',
                sessionId: childSid,
                turnId: 'ct-1',
                assistantMessageId: 'a-cf-child',
                error: 'child \x1b[31mFAIL\x1b[0m \x1b]8;;https://evil.example\x07bad\x1b]8;;\x07',
              },
            });
            emitEvent({
              seq: 12,
              eventId: 'ev-cf-3',
              ts: Date.now(),
              sessionId: daemon.sessionId,
              event: {
                type: 'turn.completed',
                sessionId: daemon.sessionId,
                turnId: tid,
                assistantMessageId: 'a-cf',
                content: 'parent finished',
              },
            });
          } else {
            emitEvent({
              seq: 20,
              eventId: 'ev-sf-1',
              ts: Date.now(),
              sessionId: daemon.sessionId,
              event: {
                type: 'turn.completed',
                sessionId: daemon.sessionId,
                turnId: tid,
                assistantMessageId: 'a-sf',
                content: '{}',
              },
            });
          }
        });
      },
    });

    try {
      // 1. Headless childErr sanitization
      const childErrOut: string[] = [];
      const childErrStderr: string[] = [];
      const codeChild = await runCli({
        argv: ['run', 'delegate task'],
        cwd: wsDir,
        isTty: false,
        standaloneDaemonOptions: { dataDir },
        stdout: (s) => childErrOut.push(s),
        stderr: (s) => childErrStderr.push(s),
      });
      expect(codeChild).toBe(1);
      expect(childErrStderr.join('')).toContain('child FAIL bad');
      expect(childErrStderr.join('')).not.toContain('\x1b');

      // 2. Headless --schema failEarly sanitization
      mode = 'schema-fail';
      const schemaStderr: string[] = [];
      const maliciousSchema = JSON.stringify({
        type: 'object',
        required: ['field_\x1b[31mRED\x1b[0m_\x1b]8;;https://evil.example\x07x\x1b]8;;\x07'],
      });
      const codeSchema = await runCli({
        argv: ['run', 'json task', '--schema', maliciousSchema],
        cwd: wsDir,
        isTty: false,
        standaloneDaemonOptions: { dataDir },
        stdout: () => {},
        stderr: (s) => schemaStderr.push(s),
      });
      expect(codeSchema).not.toBe(0);
      expect(schemaStderr.join('')).toContain('Missing required --schema fields: field_RED_x');
      expect(schemaStderr.join('')).not.toContain('\x1b');

      // 3. support-bundle export destination path sanitization
      const bundleOut: string[] = [];
      const weirdName = 'bundle-\x1b[31mred\x1b[0m.json';
      const codeBundle = await runCli({
        argv: ['support-bundle', 'export', weirdName],
        cwd: wsDir,
        isTty: true,
        standaloneDaemonOptions: { dataDir },
        stdout: (s) => bundleOut.push(s),
        stderr: () => {},
      });
      expect(codeBundle).toBe(0);
      expect(bundleOut.join('')).toContain('Exported redacted support bundle to');
      expect(bundleOut.join('')).not.toContain('\x1b');

      // 4. doctor stateDir and daemonUrl sanitization
      const dirtyDataDir = join(wsDir, 'state-\x1b[31mred\x1b[0m');
      const doctorOut: string[] = [];
      const codeDoctor = await runCli({
        argv: ['doctor'],
        cwd: wsDir,
        isTty: true,
        standaloneDaemonOptions: { dataDir: dirtyDataDir },
        stdout: (s) => doctorOut.push(s),
        stderr: () => {},
      });
      expect(codeDoctor).toBe(0);
      expect(doctorOut.join('')).toContain('State dir:');
      expect(doctorOut.join('')).not.toContain('\x1b');
    } finally {
      daemon.stop();
    }
  });
});
