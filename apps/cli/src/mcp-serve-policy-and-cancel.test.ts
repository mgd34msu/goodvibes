import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { createInitialClientState, GoodVibesClient, type ClientRuntimeState } from '@goodvibes/client-runtime';
import type { EventEnvelope, SessionRecord } from '@goodvibes/contracts';
import { startDaemon, type RunningDaemon } from '@goodvibes/daemon';
import { EventSink } from '@goodvibes/kernel';
import { spawnContainedProcess } from '@goodvibes/sandbox';
import {
  bootstrapDaemonConnection,
  createLiveSshPolicyEvaluator,
  createSshToolAuthorizer,
  handleRelayCommand,
  loadPersistedPolicyState,
  parseCliArgs,
  runCli,
} from './cli.ts';
import { buildSlashCommandMap, createBuiltinSlashCommands } from './commands.ts';
import { parseSshTarget, sshToolProgram, SshToolShimClient } from './ssh-remote.ts';
import { followEvent } from './test-live-state.ts';
import { stringToLine } from './tui/cell-grid.ts';
import { runFullScreenTuiSession, type FullScreenTuiController } from './tui/session-loop.ts';
import { resolveTuiTheme } from './tui/themes.ts';

const tmpDirs: string[] = [];
const daemons: RunningDaemon[] = [];

function makeTmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (daemons.length > 0) {
    const d = daemons.pop()!;
    await d.stop();
  }
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

function makeFakeSession(id: string, title = 'R8 Session', parentSessionId?: string): SessionRecord {
  return {
    id,
    projectId: 'proj-r8',
    ...(parentSessionId ? { parentSessionId } : {}),
    title,
    driverId: 'native',
    model: 'gpt-5',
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
  readonly state: ClientRuntimeState;
  readonly updateState: (patch: Partial<ClientRuntimeState>) => void;
  readonly emitEvent: (env: EventEnvelope) => void;
} {
  let state: ClientRuntimeState = { ...initialState };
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
    loadSessionDetail: async () => {},
    call: async (method: string, params: unknown) => {
      if (callImpl) return callImpl(method, params);
      return {};
    },
  } as unknown as GoodVibesClient;

  return {
    client,
    get state() {
      return state;
    },
    updateState: (patch: Partial<ClientRuntimeState>) => {
      state = { ...state, ...patch };
      for (const fn of stateListeners) fn(state);
    },
    emitEvent: (env: EventEnvelope) => {
      state = followEvent(state, env);
      for (const fn of stateListeners) fn(state);
      for (const fn of eventListeners) fn(env);
    },
  };
}

async function flushMicrotasks(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

async function waitUntil(predicate: () => boolean, label = 'condition', maxMs = 8_000): Promise<void> {
  const startedAt = Date.now();
  await new Promise<void>((resolveReady, rejectReady) => {
    const check = (): void => {
      try {
        if (predicate()) {
          resolveReady();
          return;
        }
      } catch (err) {
        rejectReady(err instanceof Error ? err : new Error(String(err)));
        return;
      }
      if (Date.now() - startedAt > maxMs) {
        rejectReady(new Error(`Timed out after ${maxMs}ms waiting for ${label}`));
        return;
      }
      setImmediate(check);
    };
    setImmediate(check);
  });
}

function readGridPlainText(ctrl: FullScreenTuiController): string {
  const frame = ctrl.getLastFrame()!;
  const lines: string[] = [];
  for (let y = 0; y < frame.grid.height; y += 1) {
    let row = '';
    for (let x = 0; x < frame.grid.width; x += 1) {
      row += frame.grid.getCell(x, y)?.char ?? ' ';
    }
    lines.push(row);
  }
  return lines.join('\n');
}

interface McpRpcReply {
  readonly jsonrpc?: string;
  readonly id?: string | number | null;
  readonly result?: {
    readonly isError?: boolean;
    readonly content?: ReadonlyArray<{ readonly type?: string; readonly text?: string }>;
  };
  readonly error?: { readonly code: number; readonly message: string };
}

function parseJsonRpcLines(buf: string): McpRpcReply[] {
  return buf
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l) as McpRpcReply);
}

describe('mcp serve policy and cancel', () => {
  test('F--1: goodvibes mcp serve --mode yolo enforces persisted permissions.neverRun & permissions.rules, refreshes live DB updates, and fails closed on corrupt/malformed DB', async () => {
    const dataDir = makeTmpDir('gv-r8-mcp-data-');
    const cwd = makeTmpDir('gv-r8-mcp-cwd-');
    writeFileSync(join(cwd, 'sample.txt'), 'hello-mcp-r8\n', 'utf8');

    // Seed persisted policy state in goodvibes.db
    const sink = new EventSink(join(dataDir, 'goodvibes.db'));
    try {
      sink.setSetting('permissions.neverRun', [
        { id: 'nr-r8-1', pattern: 'forbidden-mcp-r8', label: 'block forbidden-mcp-r8' },
      ]);
      sink.savePermissionRule({
        id: 'rule-r8-deny-write',
        scope: 'workspace',
        workspaceRoot: cwd,
        toolName: 'write',
        action: 'deny',
        createdAt: Date.now(),
      });
    } finally {
      sink.close();
    }

    // Shared helper returns persisted rules & neverRun
    const loaded = loadPersistedPolicyState(dataDir);
    expect(loaded.neverRunPatterns.map((p) => p.pattern)).toEqual(['forbidden-mcp-r8']);
    expect(loaded.rules.map((r) => r.toolName)).toEqual(['write']);

    // 1. Batch mcp serve --mode yolo blocks persisted neverRun even in yolo mode, allows safe exec
    const yoloLines = [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'exec', arguments: { command: 'echo forbidden-mcp-r8' } } }),
      JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'exec', arguments: { command: 'echo safe-mcp-r8' } } }),
    ].join('\n');

    let out1 = '';
    const code1 = await runCli({
      argv: ['mcp', 'serve', '--mode', 'yolo'],
      cwd,
      stdinText: yoloLines,
      stdout: (s) => { out1 += s; },
      stderr: () => {},
      standaloneDaemonOptions: { dataDir },
    });
    expect(code1).toBe(0);
    const replies1 = parseJsonRpcLines(out1);
    const r2 = replies1.find((r) => r.id === 2)!;
    const r4 = replies1.find((r) => r.id === 4)!;

    expect(r2.result?.isError).toBe(true);
    expect(r2.result?.content?.[0]?.text ?? '').toMatch(/never-run|forbidden-mcp-r8|blocked|denied/i);
    expect(r4.result?.isError).toBe(false);
    expect(r4.result?.content?.[0]?.text ?? '').toContain('safe-mcp-r8');

    // 1b. Batch mcp serve --mode just-vibes enforces persisted permissions.rules deny rule on write
    const justVibesLines = [
      JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'write', arguments: { path: 'blocked.txt', content: 'should-not-exist' } } }),
    ].join('\n');
    let out1b = '';
    const code1b = await runCli({
      argv: ['mcp', 'serve', '--mode', 'just-vibes'],
      cwd,
      stdinText: justVibesLines,
      stdout: (s) => { out1b += s; },
      stderr: () => {},
      standaloneDaemonOptions: { dataDir },
    });
    expect(code1b).toBe(0);
    const r3 = parseJsonRpcLines(out1b).find((r) => r.id === 3)!;
    expect(r3.result?.isError).toBe(true);
    expect(r3.result?.content?.[0]?.text ?? '').toMatch(/denied|rule/i);
    expect(existsSync(join(cwd, 'blocked.txt'))).toBe(false);

    // 2. Live streaming mcp serve refreshes newly persisted never-run patterns between calls
    const streamIn = new PassThrough();
    let streamOut = '';
    const servePromise = runCli({
      argv: ['mcp', 'serve', '--mode', 'yolo'],
      cwd,
      stdin: streamIn,
      stdout: (s) => { streamOut += s; },
      stderr: () => {},
      standaloneDaemonOptions: { dataDir },
    });

    streamIn.write(`${JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'exec', arguments: { command: 'echo dynamic-r8-token' } } })}\n`);
    await waitUntil(() => parseJsonRpcLines(streamOut).some((r) => r.id === 10));
    const beforeUpdate = parseJsonRpcLines(streamOut).find((r) => r.id === 10)!;
    expect(beforeUpdate.result?.isError).toBe(false);
    expect(beforeUpdate.result?.content?.[0]?.text ?? '').toContain('dynamic-r8-token');

    // Persist a new never-run rule while mcp serve is still running
    const sink2 = new EventSink(join(dataDir, 'goodvibes.db'));
    try {
      sink2.setSetting('permissions.neverRun', [
        { id: 'nr-r8-1', pattern: 'forbidden-mcp-r8', label: 'block forbidden-mcp-r8' },
        { id: 'nr-r8-2', pattern: 'dynamic-r8-token', label: 'block dynamic-r8-token' },
      ]);
    } finally {
      sink2.close();
    }

    streamIn.write(`${JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'exec', arguments: { command: 'echo dynamic-r8-token' } } })}\n`);
    await waitUntil(() => parseJsonRpcLines(streamOut).some((r) => r.id === 11));
    const afterUpdate = parseJsonRpcLines(streamOut).find((r) => r.id === 11)!;
    expect(afterUpdate.result?.isError).toBe(true);
    expect(afterUpdate.result?.content?.[0]?.text ?? '').toMatch(/never-run|dynamic-r8-token|blocked|denied/i);

    streamIn.end();
    expect(await servePromise).toBe(0);

    // 3. `doctor explain` shares loadPersistedPolicyState and denies persisted never-run pattern
    let doctorOut = '';
    const docCode = await runCli({
      argv: ['doctor', 'explain', 'echo forbidden-mcp-r8', '--mode', 'yolo', '--json'],
      cwd,
      stdout: (s) => { doctorOut += s; },
      stderr: () => {},
      standaloneDaemonOptions: { dataDir },
    });
    expect(docCode).toBe(0);
    const docParsed = JSON.parse(doctorOut) as { decision: string };
    expect(docParsed.decision).toBe('deny');

    // 4. Malformed persisted neverRun fails CLOSED in mcp serve
    const malformedDir = makeTmpDir('gv-r8-mcp-malformed-');
    const badSink = new EventSink(join(malformedDir, 'goodvibes.db'));
    try {
      badSink.setSetting('permissions.neverRun', [{ notAPattern: 123 }]);
    } finally {
      badSink.close();
    }
    let malformedOut = '';
    const malformedCode = await runCli({
      argv: ['mcp', 'serve', '--mode', 'yolo'],
      cwd,
      stdinText: JSON.stringify({ jsonrpc: '2.0', id: 20, method: 'tools/call', params: { name: 'read', arguments: { path: 'sample.txt' } } }),
      stdout: (s) => { malformedOut += s; },
      stderr: () => {},
      standaloneDaemonOptions: { dataDir: malformedDir },
    });
    expect(malformedCode).toBe(0);
    const malformedReply = parseJsonRpcLines(malformedOut).find((r) => r.id === 20)!;
    expect(malformedReply.result?.isError).toBe(true);
    expect(malformedReply.result?.content?.[0]?.text).toBe('Failed to load persisted policy state');

    // 5. Corrupt goodvibes.db fails CLOSED in mcp serve
    const corruptDir = makeTmpDir('gv-r8-mcp-corrupt-');
    writeFileSync(join(corruptDir, 'goodvibes.db'), 'NOT-A-VALID-SQLITE-DATABASE-BYTES', 'utf8');
    let corruptOut = '';
    const corruptCode = await runCli({
      argv: ['mcp', 'serve', '--mode', 'yolo'],
      cwd,
      stdinText: JSON.stringify({ jsonrpc: '2.0', id: 21, method: 'tools/call', params: { name: 'read', arguments: { path: 'sample.txt' } } }),
      stdout: (s) => { corruptOut += s; },
      stderr: () => {},
      standaloneDaemonOptions: { dataDir: corruptDir },
    });
    expect(corruptCode).toBe(0);
    const corruptReply = parseJsonRpcLines(corruptOut).find((r) => r.id === 21)!;
    expect(corruptReply.result?.isError).toBe(true);
    expect(corruptReply.result?.content?.[0]?.text).toBe('Failed to load persisted policy state');
  });

  test('F--1: goodvibes mcp serve dispatches stdin concurrently so notifications/cancelled aborts in-flight tools/call and diverts console.{log,info,debug} away from stdout', async () => {
    const dataDir = makeTmpDir('gv-r8-mcp-conc-data-');
    const cwd = makeTmpDir('gv-r8-mcp-conc-cwd-');

    const flagPath = join(cwd, 'exec-started.flag');
    const streamIn = new PassThrough();
    let stdoutBuf = '';
    const divertedErrors: string[] = [];

    const origLog = console.log;
    const origInfo = console.info;
    const origDebug = console.debug;
    const origError = console.error;

    console.error = (...args: unknown[]) => {
      divertedErrors.push(args.map(String).join(' '));
    };

    try {
      const servePromise = runCli({
        argv: ['mcp', 'serve', '--mode', 'yolo'],
        cwd,
        stdin: streamIn,
        stdout: (s) => { stdoutBuf += s; },
        stderr: () => {},
        standaloneDaemonOptions: { dataDir },
      });

      // Wait until mcp serve has loaded lazily and installed its console diversions
      await waitUntil(() => console.log !== origLog, 'mcp serve console diversion');
      expect(console.log).not.toBe(origLog);
      expect(console.info).not.toBe(origInfo);
      expect(console.debug).not.toBe(origDebug);

      // Start a long-running exec tool call that signals readiness via file and blocks until cancelled
      const longCmd = 'touch exec-started.flag && tail -f /dev/null';
      streamIn.write(`${JSON.stringify({ jsonrpc: '2.0', id: 42, method: 'tools/call', params: { name: 'exec', arguments: { command: longCmd } } })}\n`);
      await waitUntil(
        () => existsSync(flagPath) || parseJsonRpcLines(stdoutBuf).some((r) => r.id === 42),
        `exec-started.flag (stdout=${stdoutBuf})`,
      );
      expect(existsSync(flagPath) ? 'flag-created' : `early-exit:${stdoutBuf}`).toBe('flag-created');

      // Stray console logs while mcp serve is active must NOT touch stdout JSON-RPC framing
      console.log('stray-log-r8');
      console.info('stray-info-r8');
      console.debug('stray-debug-r8');

      // Send a concurrent ping AND cancel notification while id=42 is in flight
      streamIn.write(`${JSON.stringify({ jsonrpc: '2.0', id: 43, method: 'ping' })}\n`);
      await waitUntil(() => parseJsonRpcLines(stdoutBuf).some((r) => r.id === 43));

      // Ping responded concurrently while id=42 is still running!
      expect(parseJsonRpcLines(stdoutBuf).some((r) => r.id === 42)).toBe(false);

      // Now cancel id=42 concurrently via notifications/cancelled
      streamIn.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 42 } })}\n`);
      await waitUntil(() => parseJsonRpcLines(stdoutBuf).some((r) => r.id === 42));

      streamIn.end();
      const exitCode = await servePromise;
      expect(exitCode).toBe(0);

      // Every stdout line must be valid JSON-RPC 2.0 with zero console corruption
      const rawLines = stdoutBuf.split('\n').map((l) => l.trim()).filter(Boolean);
      expect(rawLines.length).toBeGreaterThanOrEqual(2);
      for (const line of rawLines) {
        const parsed = JSON.parse(line) as McpRpcReply;
        expect(parsed.jsonrpc).toBe('2.0');
      }
      expect(stdoutBuf).not.toContain('stray-log-r8');
      expect(stdoutBuf).not.toContain('stray-info-r8');
      expect(stdoutBuf).not.toContain('stray-debug-r8');

      expect(divertedErrors).toContain('stray-log-r8');
      expect(divertedErrors).toContain('stray-info-r8');
      expect(divertedErrors).toContain('stray-debug-r8');

      const cancelledReply = parseJsonRpcLines(stdoutBuf).find((r) => r.id === 42)!;
      expect(cancelledReply.result?.isError).toBe(true);
    } finally {
      console.error = origError;
    }

    // Originals must be restored cleanly in finally
    expect(console.log).toBe(origLog);
    expect(console.info).toBe(origInfo);
    expect(console.debug).toBe(origDebug);
  });

  test('F--2: --ssh SshToolShimClient authorizer passes targetPaths, argv-extracted command, and rawInput so pathPrefix deny & never-run block write/pty_open/mcp_spawn', async () => {
    const dir = makeTmpDir('gv-r8-ssh-');
    const pythonBin = Bun.which('python3');
    expect(pythonBin).not.toBeNull();

    const daemon = await startDaemon({ dataDir: dir, port: 0 });
    daemons.push(daemon);

    const client = new GoodVibesClient({ wsUrl: daemon.wsUrl, token: daemon.token, reconnect: false });
    await client.connect();
    try {
      const evaluateSshPolicy = createLiveSshPolicyEvaluator(client);
      const sshClient = new SshToolShimClient(
        parseSshTarget(`devbox:${dir}`),
        createSshToolAuthorizer({
          evaluateSshPolicy,
          getSessionId: () => 'sess-r8-ssh',
          getMode: () => 'just-vibes',
          workspaceRoot: dir,
          destination: 'devbox',
        }),
        {
          cwd: dir,
          spawnImpl: () =>
            spawnContainedProcess([pythonBin!, '-u', '-c', sshToolProgram()], {
              cwd: dir,
              sandboxPolicy: 'host',
              stdin: 'pipe',
              stdout: 'pipe',
              stderr: 'pipe',
            }),
        },
      );

      await sshClient.start();
      try {
        // 1. pathPrefix-scoped ssh.write deny rule blocks prod/config.yaml while permitting dev/config.yaml
        await client.call('permissions.rules.add', {
          scope: 'workspace',
          action: 'deny',
          toolName: 'ssh.write',
          workspaceRoot: dir,
          pathPrefix: 'prod/',
        });

        await expect(
          sshClient.invokeTool('write', { path: 'prod/config.yaml', content: 'blocked: true\n', change: '1' }),
        ).rejects.toThrow(/denied locally/i);
        expect(existsSync(join(dir, 'prod/config.yaml'))).toBe(false);

        const devWrite = (await sshClient.invokeTool('write', { path: 'dev/config.yaml', content: 'ok: true\n', change: '2' })) as { isMade: boolean };
        expect(devWrite.isMade).toBe(true);
        expect(existsSync(join(dir, 'dev/config.yaml'))).toBe(true);

        // 2. Builtin catastrophic never-run blocks pty_open and mcp_spawn invoked via argv: ['rm', '-rf', '/']
        await expect(
          sshClient.invokeTool('pty_open', { argv: ['rm', '-rf', '/'] }),
        ).rejects.toThrow(/denied locally|never-run|catastrophic/i);

        await expect(
          sshClient.invokeTool('mcp_spawn', { argv: ['rm', '-rf', '/'] }),
        ).rejects.toThrow(/denied locally|never-run|catastrophic/i);

        // 3. Persisted custom never-run pattern also blocks pty_open / mcp_spawn via argv
        await client.call('permissions.neverRun.add', { pattern: 'poison-argv-r8' });
        await expect(
          sshClient.invokeTool('pty_open', { argv: ['echo', 'poison-argv-r8'] }),
        ).rejects.toThrow(/denied locally|never-run/i);
        await expect(
          sshClient.invokeTool('mcp_spawn', { argv: ['echo', 'poison-argv-r8'] }),
        ).rejects.toThrow(/denied locally|never-run/i);
      } finally {
        await sshClient.close();
      }
    } finally {
      client.disconnect();
    }

    // 4. Direct verification that createSshToolAuthorizer forwards targetPaths, argv command, and rawInput
    const capturedRequests: Array<Record<string, unknown>> = [];
    const authorizer = createSshToolAuthorizer({
      evaluateSshPolicy: async (req) => {
        capturedRequests.push(req as unknown as Record<string, unknown>);
        return { action: 'allow', reason: 'ok', decidedBy: 'rule' };
      },
      getSessionId: () => 'sess-capture',
      getMode: () => 'yolo',
      workspaceRoot: dir,
      destination: 'devbox',
    });
    const params = { path: 'prod/config.yaml', cwd: 'prod', argv: ['echo', 'hello'] };
    await authorizer('pty_open', params);
    expect(capturedRequests.length).toBe(1);
    expect(capturedRequests[0]!['targetPaths']).toEqual(['prod/config.yaml', 'prod']);
    expect(capturedRequests[0]!['command']).toBe('echo hello');
    expect(capturedRequests[0]!['rawInput']).toBe(params);
  });

  test('F--3: full-screen TUI --no-color forces TuiCompositor capability none with ZERO \\x1b[38; or \\x1b[48; SGR color codes even when NO_COLOR env is unset', async () => {
    const prevNoColor = process.env['NO_COLOR'];
    delete process.env['NO_COLOR'];
    try {
      const dir = makeTmpDir('gv-r8-nocolor-');
      const sess = makeFakeSession('sess-r8-nocolor', 'NoColor Session');
      const harness = makeHarnessClient({
        ...createInitialClientState(),
        connection: 'connected',
        cursor: 1,
        sessions: [sess],
        messagesBySession: {
          [sess.id]: [
            {
              id: 'm-1',
              sessionId: sess.id,
              role: 'assistant',
              content: 'Hello selectable transcript text for no-color proof.',
              deliveryState: 'sent',
              createdAt: Date.now(),
              updatedAt: Date.now(),
            },
          ],
        },
      });

      let ctrl: FullScreenTuiController | undefined;
      let readyResolve!: () => void;
      const readyPromise = new Promise<void>((r) => { readyResolve = r; });
      const cmds = createBuiltinSlashCommands();
      let stdoutBuf = '';

      const loopPromise = runFullScreenTuiSession({
        client: harness.client,
        cwd: dir,
        dataDir: dir,
        cliVersion: '4.0.0-test',
        initialSession: sess,
        initialAgentPaneOpen: true,
        initialThemeId: 'goodvibes-dark',
        initialModeOverride: undefined,
        noColor: true,
        quiet: false,
        verbose: false,
        toolCount: 4,
        initialHistory: [],
        commands: cmds,
        slashMap: buildSlashCommandMap(cmds),
        getEffectiveTheme: (tid, probedMode) => resolveTuiTheme(tid, { ...process.env, NO_COLOR: '1' }, dir, probedMode),
        executeLine: async () => {},
        writeStdout: (ansi) => { stdoutBuf += ansi; },
        getSize: () => ({ cols: 100, rows: 24 }),
        subscribeStdin: () => () => {},
        paletteProbeTimeoutMs: 1,
        onReadyController: (c) => { ctrl = c; readyResolve(); },
      });
      await readyPromise;

      // 1. Emit tool call + result to populate Work Tree beads (which contain ANSI-256 colors in their strings)
      harness.emitEvent({
        seq: 2,
        eventId: 'ev-nc-1',
        ts: Date.now(),
        sessionId: sess.id,
        event: {
          type: 'turn.tool_call',
          sessionId: sess.id,
          turnId: 'turn-1',
          tool: { callId: 'c-nc-1', toolName: 'edit', label: 'src/app.ts', status: 'running', startedAt: Date.now() },
        },
      });
      harness.emitEvent({
        seq: 3,
        eventId: 'ev-nc-2',
        ts: Date.now(),
        sessionId: sess.id,
        event: {
          type: 'turn.tool_result',
          sessionId: sess.id,
          turnId: 'turn-1',
          callId: 'c-nc-1',
          status: 'done',
          detail: '@@ -1 +1 @@\n-old\n+new',
          finishedAt: Date.now() + 5,
        },
      });

      // 2. Make a mouse drag selection (SGR mouse press + drag -> paints selection highlight cell.bg)
      ctrl!.feedInput('\x1b[<0;5;4M');
      ctrl!.feedInput('\x1b[<32;25;4M');
      ctrl!.feedInput('\x1b[<0;25;4m');

      // 3. Open workspace modal (Context Inspector paints dimmed backdrop + ANSI-256 modal chrome)
      const modalPromise = ctrl!.openWorkspaceModal('context');
      await flushMicrotasks();
      ctrl!.feedInput('\x1b');
      await modalPromise;

      ctrl!.exit();
      await loopPromise;

      expect(stdoutBuf.length).toBeGreaterThan(0);
      expect(stdoutBuf).not.toMatch(/\x1b\[[0-9;]*38;/);
      expect(stdoutBuf).not.toMatch(/\x1b\[[0-9;]*48;/);
    } finally {
      if (prevNoColor === undefined) delete process.env['NO_COLOR'];
      else process.env['NO_COLOR'] = prevNoColor;
    }
  });

  test('F--4: lane-scoped clearLaneTools preserves in-flight child subagent bead across parent turn.completed/turn.started so child turn.tool_result updates in-place', async () => {
    const dir = makeTmpDir('gv-r8-lane-tools-');
    const parentSess = makeFakeSession('sess-parent-r8', 'Parent Session');
    const childSess = makeFakeSession('sess-child-r8', 'Worker Subagent', parentSess.id);
    const harness = makeHarnessClient({
      ...createInitialClientState(),
      connection: 'connected',
      cursor: 1,
      sessions: [parentSess],
      messagesBySession: { [parentSess.id]: [] },
    });

    let ctrl: FullScreenTuiController | undefined;
    let readyResolve!: () => void;
    const readyPromise = new Promise<void>((r) => { readyResolve = r; });
    const cmds = createBuiltinSlashCommands();

    const loopPromise = runFullScreenTuiSession({
      client: harness.client,
      cwd: dir,
      dataDir: dir,
      cliVersion: '4.0.0-test',
      initialSession: parentSess,
      initialAgentPaneOpen: true,
      initialThemeId: 'plain',
      initialModeOverride: undefined,
      noColor: true,
      quiet: false,
      verbose: false,
      toolCount: 4,
      initialHistory: [],
      commands: cmds,
      slashMap: buildSlashCommandMap(cmds),
      getEffectiveTheme: () => resolveTuiTheme('plain'),
      executeLine: async () => {},
      writeStdout: () => {},
      getSize: () => ({ cols: 120, rows: 30 }),
      subscribeStdin: () => () => {},
      paletteProbeTimeoutMs: 1,
      onReadyController: (c) => { ctrl = c; readyResolve(); },
    });
    await readyPromise;

    const now = Date.now();
    // 1. Parent starts turn 1 and spawns child subagent
    harness.emitEvent({
      seq: 2,
      eventId: 'ev-lt-1',
      ts: now,
      sessionId: parentSess.id,
      event: {
        type: 'turn.started',
        sessionId: parentSess.id,
        turnId: 'pt-1',
        driverId: 'native',
        userMessageId: 'pu-1',
        assistantMessageId: 'pm-1',
      },
    });
    harness.emitEvent({
      seq: 3,
      eventId: 'ev-lt-2',
      ts: now + 1,
      sessionId: childSess.id,
      event: { type: 'session.created', session: childSess, agent: true },
    });

    // 2. Child starts an in-flight tool call
    harness.emitEvent({
      seq: 4,
      eventId: 'ev-lt-3',
      ts: now + 2,
      sessionId: childSess.id,
      event: {
        type: 'turn.tool_call',
        sessionId: childSess.id,
        turnId: 'ct-1',
        tool: {
          callId: 'call-child-unique-r8',
          toolName: 'exec',
          label: 'child-task-r8',
          status: 'running',
          startedAt: now + 2,
        },
      },
    });

    // 3. Parent completes turn 1 AND starts turn 2 while child tool call is STILL in flight
    harness.emitEvent({
      seq: 5,
      eventId: 'ev-lt-4',
      ts: now + 3,
      sessionId: parentSess.id,
      event: {
        type: 'turn.completed',
        sessionId: parentSess.id,
        turnId: 'pt-1',
        assistantMessageId: 'pm-1',
        content: 'Parent turn 1 done',
      },
    });
    harness.emitEvent({
      seq: 6,
      eventId: 'ev-lt-5',
      ts: now + 4,
      sessionId: parentSess.id,
      event: {
        type: 'turn.started',
        sessionId: parentSess.id,
        turnId: 'pt-2',
        driverId: 'native',
        userMessageId: 'pu-2',
        assistantMessageId: 'pm-2',
      },
    });

    // 4. Child tool call finishes — must update its original bead IN-PLACE (not duplicate or leave stuck running)
    harness.emitEvent({
      seq: 7,
      eventId: 'ev-lt-6',
      ts: now + 50,
      sessionId: childSess.id,
      event: {
        type: 'turn.tool_result',
        sessionId: childSess.id,
        turnId: 'ct-1',
        callId: 'call-child-unique-r8',
        status: 'done',
        detail: 'child-finished-ok',
        finishedAt: now + 50,
      },
    });

    const renderedText = readGridPlainText(ctrl!);
    // Must appear exactly once with toolName 'exec' and arg 'child-task-r8'
    const matches = renderedText.match(/child-task-r8/g) ?? [];
    expect(matches.length).toBe(1);
    // Must NOT fall back to raw callId as tool name (which happens when activeTools entry was wiped)
    expect(renderedText).not.toContain('call-child-unique-r8');
    // The single bead must be completed (`*` or `✓` + `48ms`), NOT stuck running (`o` without elapsedMs)
    const beadLine = renderedText.split('\n').find((l) => l.includes('child-task-r8')) ?? '';
    expect(beadLine).toMatch(/[*✓]/);
    expect(beadLine).toContain('Ran');
    expect(beadLine).toContain('48ms');

    // 5. The child's own line says it is done
    harness.emitEvent({
      seq: 8,
      eventId: 'ev-lt-7',
      ts: now + 60,
      sessionId: childSess.id,
      event: {
        type: 'turn.completed',
        sessionId: childSess.id,
        turnId: 'ct-1',
        assistantMessageId: 'reply-ct-1',
        content: 'child done',
      },
    });
    expect(readGridPlainText(ctrl!)).toMatch(/Worker Subagent +✓ done/);

    ctrl!.exit();
    await loopPromise;
  });

  test('F--1: stringToLine consumes SGR 58 (underline color) subparameters without corrupting fg/bold/dim/strikethrough/reverse', () => {
    // 1. 58;2;255;0;0 must not apply dim (2) or reset (0) after bold + green fg
    const lineRgb = stringToLine('\x1b[1;38;2;0;255;0;58;2;255;0;0mhi', { width: 4 });
    for (const idx of [0, 1]) {
      const cell = lineRgb[idx]!;
      expect(cell.char).toBe(idx === 0 ? 'h' : 'i');
      expect(cell.bold).toBe(true);
      expect(cell.fg).toBe('#00ff00');
      expect(cell.bg).toBe('');
      expect(cell.dim).toBe(false);
      expect(cell.strikethrough).toBe(false);
    }

    // 2. 58;5;9 must not turn on strikethrough (9)
    const lineIdx9 = stringToLine('\x1b[58;5;9mhi', { width: 4 });
    for (const idx of [0, 1]) {
      const cell = lineIdx9[idx]!;
      expect(cell.char).toBe(idx === 0 ? 'h' : 'i');
      expect(cell.strikethrough).toBe(false);
      expect(cell.dim).toBe(false);
      expect(cell.bold).toBe(false);
      expect(cell.fg).toBe('');
      expect(cell.bg).toBe('');
    }

    // 3. 58;5;7 must not turn on reverse (7, which swaps default fg/bg to '#111111'/'#e5e7eb')
    const lineIdx7 = stringToLine('\x1b[58;5;7mhi', { width: 4 });
    for (const idx of [0, 1]) {
      const cell = lineIdx7[idx]!;
      expect(cell.char).toBe(idx === 0 ? 'h' : 'i');
      expect(cell.strikethrough).toBe(false);
      expect(cell.dim).toBe(false);
      expect(cell.bold).toBe(false);
      expect(cell.fg).toBe('');
      expect(cell.bg).toBe('');
    }

    // 4. Colon-separated ITU T.416 underline color (58:2::255:0:0 and 58:5:9) also stays safe
    const lineColon = stringToLine('\x1b[1;4:3;58:2::255:0:0;58:5:9mhi', { width: 4 });
    expect(lineColon[0]!.bold).toBe(true);
    expect(lineColon[0]!.underline).toBe(true);
    expect(lineColon[0]!.dim).toBe(false);
    expect(lineColon[0]!.strikethrough).toBe(false);
    expect(lineColon[0]!.fg).toBe('');
    expect(lineColon[0]!.bg).toBe('');
  });

  test('offline loadPersistedPolicyState stays strictly read-only without bumping runtime_epoch, import-v3 honors home-lock, --ssh isolates when lock is busy, and relay serve starts cleanly', async () => {
    const dataDir = makeTmpDir('gv-lock-readonly-');
    const dbPath = join(dataDir, 'goodvibes.db');

    // 1. Seed DB and record runtime_epoch
    const sink = new EventSink(dbPath);
    let epochAfterSeed = 0;
    try {
      sink.setSetting('permissions.mode', 'plan');
      sink.setSetting('permissions.neverRun', [
        { id: 'nr-ro-1', pattern: 'rm -rf /tmp/forbidden', label: 'block rm' },
      ]);
      sink.savePermissionRule({
        id: 'rule-ro-1',
        scope: 'always',
        toolName: 'exec',
        commandPrefix: 'git push',
        action: 'deny',
        createdAt: 1000,
      });
      epochAfterSeed = sink.getRuntimeEpoch();
      expect(epochAfterSeed).toBe(1);
    } finally {
      sink.close();
    }

    // Call loadPersistedPolicyState multiple times -> MUST NOT bump runtime_epoch!
    const loaded1 = loadPersistedPolicyState(dataDir);
    const loaded2 = loadPersistedPolicyState(dataDir);
    expect(loaded1.savedMode).toBe('plan');
    expect(loaded1.neverRunPatterns.map((p) => p.pattern)).toEqual(['rm -rf /tmp/forbidden']);
    expect(loaded1.rules.map((r) => r.commandPrefix)).toEqual(['git push']);
    expect(loaded2).toEqual(loaded1);

    const { Database } = await import('bun:sqlite');
    const roCheck = new Database(dbPath, { readonly: true });
    try {
      const epochRow = roCheck.query<{ value_int: number }, []>(
        "SELECT value_int FROM runtime_meta WHERE key = 'runtime_epoch'",
      ).get();
      expect(epochRow?.value_int).toBe(epochAfterSeed);
    } finally {
      roCheck.close();
    }

    // 2. Simulate an active daemon process holding the kernel SQLite BEGIN IMMEDIATE home lock on dataDir
    const externalLockDb = new Database(join(dataDir, 'owner.writer.sqlite'));
    try {
      externalLockDb.exec('PRAGMA journal_mode = MEMORY;');
      externalLockDb.exec('BEGIN IMMEDIATE;');
      writeFileSync(join(dataDir, 'owner.json'), JSON.stringify({ pid: 424242, claimedAt: Date.now() }), 'utf8');

      // 2a. `goodvibes import-v3` MUST refuse cleanly (exit 1) when another process holds the home lock
      const legacySourceDir = mkdtempSync(join(tmpdir(), 'gv-legacy-v3-src-'));
      let importErr = '';
      const importCode = await runCli({
        argv: ['import-v3', '--source', legacySourceDir],
        cwd: dataDir,
        stdout: () => {},
        stderr: (s) => { importErr += s; },
        standaloneDaemonOptions: { dataDir },
      });
      rmSync(legacySourceDir, { recursive: true, force: true });
      expect(importCode).toBe(1);
      expect(importErr).toMatch(/import-v3|already owned|lock/i);

      // 2b. `--ssh` MUST NOT crash with HomeLockBusyError when a local daemon holds the home lock;
      //     it falls back to an isolated ephemeral SSH client dataDir seeded read-only with settings/rules!
      const sshConn = await bootstrapDaemonConnection({
        standalone: false,
        sshTarget: 'dev@remote.example:/srv/app',
        dataDir,
      });
      try {
        expect(sshConn.embeddedDaemon).not.toBeNull();
        expect(sshConn.ephemeralStandaloneDir).not.toBeNull();
        expect(sshConn.embeddedDaemon!.dataDir).toBe(sshConn.ephemeralStandaloneDir!);
        expect(sshConn.embeddedDaemon!.sink.getSetting('permissions.mode', '')).toBe('plan');
        expect(sshConn.embeddedDaemon!.sink.listPermissionRules().map((r) => r.commandPrefix)).toEqual(['git push']);
      } finally {
        if (sshConn.embeddedDaemon) await sshConn.embeddedDaemon.stop();
        if (sshConn.ephemeralStandaloneDir) rmSync(sshConn.ephemeralStandaloneDir, { recursive: true, force: true });
      }
    } finally {
      try { externalLockDb.exec('ROLLBACK;'); } catch { /* ignore */ }
      externalLockDb.close();
    }

    // 3. `goodvibes relay serve` CLI arg parsing, usage error on bad subcommand, and live /health endpoint
    const parsedRelay = parseCliArgs(['relay', 'serve', '--hostname', '127.0.0.1', '--port', '0']);
    expect(parsedRelay.parseError).toBeUndefined();
    expect(parsedRelay.command).toBe('relay');
    expect(parsedRelay.subArgs).toEqual(['serve']);
    expect(parsedRelay.hostname).toBe('127.0.0.1');
    expect(parsedRelay.port).toBe(0);

    let badRelayErr = '';
    const badRelayCode = await runCli({
      argv: ['relay', 'unknown-sub'],
      cwd: dataDir,
      stdout: () => {},
      stderr: (s) => { badRelayErr += s; },
    });
    expect(badRelayCode).toBe(2);
    expect(badRelayErr).toContain('goodvibes relay serve');

    const abortCtrl = new AbortController();
    let relayOut = '';
    let healthCheckOk = false;
    const relayExit = await handleRelayCommand({
      parsed: parsedRelay,
      out: (s) => { relayOut += s; },
      errOut: () => {},
      abortSignal: abortCtrl.signal,
      onStarted: (handle) => {
        void (async () => {
          if (handle.healthUrl) {
            const resp = await fetch(handle.healthUrl);
            healthCheckOk = resp.ok;
          }
          abortCtrl.abort();
        })();
      },
    });
    expect(relayExit).toBe(0);
    expect(relayOut).toContain('relay server listening on ws://127.0.0.1:');
    expect(healthCheckOk).toBe(true);
  });
});
