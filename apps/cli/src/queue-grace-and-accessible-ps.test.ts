import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { createInitialClientState, type ClientRuntimeState, type GoodVibesClient } from '@goodvibes/client-runtime';
import type { EventEnvelope, FleetNodeRecord, SessionRecord } from '@goodvibes/contracts';
import type { AgentDriver, DriverSession } from '@goodvibes/driver-core';
import {
  buildSlashCommandMap,
  createBuiltinSlashCommands,
  PARAMETERIZED_SLASH_COMMANDS as CLI_PARAMETERIZED_SLASH_COMMANDS,
  resolveTuiTheme,
  runCli,
  runFullScreenTuiSession,
} from './cli.ts';
import { PARAMETERIZED_SLASH_COMMANDS } from './commands.ts';
import {
  NativeConversationIntakeJournal,
  NativeIntakeJournalError,
  validateIntakeBinding,
  validateJournalRecord,
  type IntakeBinding,
} from './intake-journal.ts';
import { runInteractivePicker } from './tui/palette.ts';
import type { FullScreenTuiController } from './tui/session-loop.ts';

const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

type CancelTestMode =
  | 'queue-delete-rpc-error'
  | 'queue-delete-rpc-error-before-send-resolved'
  | 'queue-delete-not-found-detail-fails'
  | 'queue-delete-not-found-still-queued-t1-active'
  | 'queue-delete-not-found-dequeued-t2-not-active-t1-active'
  | 'queue-delete-not-found-already-gone-t1-active'
  | 'queue-delete-not-found-dequeued-t2-active-cancel-true'
  | 'queue-delete-not-found-dequeued-t2-active-cancel-false';

function startR13CancelDaemon(dataDir: string, wsDir: string, triggerSigint: () => void) {
  const token = 'r13-cancel-local-token';
  const sessionId = 'sess-r13-cancel';
  const itemId = 'q-item-r13';
  const now = Date.now();
  let mode: CancelTestMode = 'queue-delete-rpc-error';
  let queueDeleteCalls = 0;
  let sessionDetailCalls = 0;
  let turnCancelCalls = 0;

  const baseSession: SessionRecord = {
    id: sessionId,
    projectId: 'proj-r13',
    title: 'R13 Cancel Safety Session',
    driverId: 'native',
    model: 'gpt-5',
    status: 'running',
    activeTurnId: 'T1',
    createdAt: now,
    updatedAt: now,
  };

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
        const replyErr = (error: string): void => {
          ws.send(JSON.stringify({ kind: 'rpc.response', requestId: msg.requestId, ok: false, error }));
        };

        if (msg.method === 'shell.snapshot') {
          replyOk({
            cursor: 1,
            permissionMode: 'jev-decides',
            autonomyLevel: 'medium',
            defaultDriver: 'native',
            providerDrivers: {},
            drivers: [],
            projects: [{ id: 'proj-r13', name: basename(wsDir) || 'workspace', path: wsDir, createdAt: now, updatedAt: now }],
            sessions: [baseSession],
            approvals: [],
            fleet: [],
            previews: [],
          });
          return;
        }
        if (msg.method === 'project.upsert') {
          replyOk({ id: 'proj-r13', name: basename(wsDir) || 'workspace', path: wsDir, createdAt: now, updatedAt: now });
          return;
        }
        if (msg.method === 'session.create') {
          replyOk(baseSession);
          return;
        }
        if (msg.method === 'turn.send') {
          if (mode === 'queue-delete-rpc-error-before-send-resolved') {
            queueMicrotask(() => {
              triggerSigint();
              queueMicrotask(() => {
                replyOk({ queued: true, messageId: itemId });
              });
            });
            return;
          }
          replyOk({ queued: true, messageId: itemId });
          return;
        }
        if (msg.method === 'queue.delete') {
          queueDeleteCalls += 1;
          if (mode === 'queue-delete-rpc-error' || mode === 'queue-delete-rpc-error-before-send-resolved') {
            replyErr('Transient SQLite busy error');
            return;
          }
          replyOk({ ok: true, deleted: false });
          return;
        }
        if (msg.method === 'session.detail') {
          sessionDetailCalls += 1;
          if (mode === 'queue-delete-not-found-detail-fails') {
            replyErr('Detail temporarily unavailable');
            return;
          }
          if (mode === 'queue-delete-not-found-still-queued-t1-active') {
            replyOk({
              cursor: 2,
              session: { ...baseSession, activeTurnId: 'T1' },
              messages: [],
              queued: [{ id: itemId, sessionId, content: 'queued prompt', position: 0, createdAt: now }],
              checkpoints: [],
            });
            return;
          }
          if (mode === 'queue-delete-not-found-dequeued-t2-not-active-t1-active') {
            replyOk({
              cursor: 2,
              session: { ...baseSession, activeTurnId: 'T1' },
              messages: [
                {
                  id: itemId,
                  sessionId,
                  turnId: 'T2',
                  role: 'user',
                  content: 'queued prompt',
                  deliveryState: 'sent',
                  createdAt: now,
                  updatedAt: now,
                },
              ],
              queued: [],
              checkpoints: [],
            });
            return;
          }
          if (mode === 'queue-delete-not-found-already-gone-t1-active') {
            replyOk({
              cursor: 2,
              session: { ...baseSession, activeTurnId: 'T1' },
              messages: [
                {
                  id: 'unrelated-msg-1',
                  sessionId,
                  turnId: 'T1',
                  role: 'user',
                  content: 'unrelated active turn',
                  deliveryState: 'sent',
                  createdAt: now,
                  updatedAt: now,
                },
              ],
              queued: [],
              checkpoints: [],
            });
            return;
          }
          // Confirmed: our itemId was dequeued and IS the active turn `T2`
          replyOk({
            cursor: 2,
            session: { ...baseSession, activeTurnId: 'T2' },
            messages: [
              {
                id: itemId,
                sessionId,
                turnId: 'T2',
                role: 'user',
                content: 'queued prompt',
                deliveryState: 'sent',
                createdAt: now,
                updatedAt: now,
              },
            ],
            queued: [],
            checkpoints: [],
          });
          return;
        }
        if (msg.method === 'turn.cancel') {
          turnCancelCalls += 1;
          if (mode === 'queue-delete-not-found-dequeued-t2-active-cancel-true') {
            replyOk({ ok: true, cancelled: true });
          } else {
            replyOk({ ok: true, cancelled: false });
          }
          return;
        }
        replyOk({});
      },
    },
  });

  const url = `http://127.0.0.1:${server.port}`;
  const wsUrl = `ws://127.0.0.1:${server.port}/ws`;
  writeFileSync(
    join(dataDir, 'daemon.json'),
    JSON.stringify({ pid: process.pid, url, wsUrl, token }),
    'utf8',
  );

  return {
    url,
    sessionId,
    setMode: (next: CancelTestMode) => { mode = next; },
    resetCounts: () => {
      queueDeleteCalls = 0;
      sessionDetailCalls = 0;
      turnCancelCalls = 0;
    },
    getCounts: () => ({ queueDeleteCalls, sessionDetailCalls, turnCancelCalls }),
    stop: () => { server.stop(true); },
  };
}

function startR13FleetAndSetupDaemon(dataDir: string, wsDir: string) {
  const token = 'r13-fleet-local-token';
  const now = Date.now();
  let defaultDriver = 'native';
  let permissionMode = 'jev-decides';
  const fleetNodes: FleetNodeRecord[] = [
    {
      id: 'node-alpha-1',
      label: 'Alpha Worker',
      kind: 'subagent',
      isBackgroundService: false,
      driverId: 'native',
      status: 'running',
      updatedAt: now,
    },
  ];
  const connectedSockets = new Set<{ send(data: string): void }>();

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
      open(ws) {
        connectedSockets.add(ws);
      },
      close(ws) {
        connectedSockets.delete(ws);
      },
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

        if (msg.method === 'shell.snapshot') {
          replyOk({
            cursor: 1,
            permissionMode,
            autonomyLevel: 'medium',
            defaultDriver,
            providerDrivers: {},
            drivers: [],
            projects: [{ id: 'proj-r13-ops', name: basename(wsDir) || 'workspace', path: wsDir, createdAt: now, updatedAt: now }],
            sessions: [],
            approvals: [],
            fleet: fleetNodes,
            previews: [],
          });
          return;
        }
        if (msg.method === 'providers.list') {
          replyOk({ providers: [{ id: 'openai', configured: true }] });
          return;
        }
        if (msg.method === 'drivers.status') {
          replyOk({
            drivers: [
              { id: 'native', installed: true, authenticated: true },
              { id: 'codex', installed: true, authenticated: true },
            ],
          });
          return;
        }
        if (msg.method === 'drivers.setDefault') {
          if (typeof msg.params?.['driverId'] === 'string') {
            defaultDriver = msg.params['driverId'];
          }
          replyOk({ ok: true, defaultDriver });
          return;
        }
        if (msg.method === 'permissions.setMode') {
          if (typeof msg.params?.['mode'] === 'string') {
            permissionMode = msg.params['mode'];
          }
          replyOk({ ok: true, mode: permissionMode });
          return;
        }
        if (msg.method === 'fleet.list') {
          replyOk({ nodes: [...fleetNodes] });
          return;
        }
        replyOk({});
      },
    },
  });

  const url = `http://127.0.0.1:${server.port}`;
  const wsUrl = `ws://127.0.0.1:${server.port}/ws`;
  writeFileSync(
    join(dataDir, 'daemon.json'),
    JSON.stringify({ pid: process.pid, url, wsUrl, token }),
    'utf8',
  );

  return {
    url,
    getState: () => ({ defaultDriver, permissionMode }),
    emitFleetUpdate: (label: string) => {
      const updatedNode: FleetNodeRecord = {
        id: 'node-alpha-1',
        label,
        kind: 'subagent',
        isBackgroundService: false,
        driverId: 'native',
        status: 'running',
        updatedAt: Date.now(),
      };
      fleetNodes[0] = updatedNode;
      const frame = JSON.stringify({
        kind: 'event',
        envelope: {
          seq: 10,
          eventId: `ev-fleet-${Date.now()}`,
          ts: Date.now(),
          event: { type: 'fleet.upserted', node: updatedNode },
        },
      });
      for (const ws of connectedSockets) {
        ws.send(frame);
      }
    },
    stop: () => { server.stop(true); },
  };
}

function createNoopDriver(): AgentDriver {
  return {
    id: 'native',
    displayName: 'GoodVibes Native (R13 Test)',
    capabilities: { streaming: true, tools: true, steer: true, rollback: true, usageProbe: false },
    async probeStatus() {
      return {
        id: 'native',
        displayName: 'GoodVibes Native (R13 Test)',
        installed: true,
        authenticated: true,
        models: ['openai/gpt-4.1'],
        capabilities: this.capabilities,
      };
    },
    async startSession(opts): Promise<DriverSession> {
      return {
        driverId: 'native',
        sessionId: opts.sessionId,
        async sendTurn(prompt, cb) {
          const reply = `echo:${prompt}`;
          cb.onDelta(reply);
          return { content: reply, cancelled: false };
        },
        async interrupt() {},
        async stop() {},
      };
    },
  };
}

function makeHarnessClient(initial: ClientRuntimeState) {
  let state = initial;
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
    loadSessionDetail: async () => ({
      cursor: 1,
      session: state.sessions[0]!,
      messages: [],
      queued: [],
      checkpoints: [],
    }),
    call: async (method: string) => {
      if (method === 'fleet.list') {
        return {
          nodes: [
            {
              id: 'node-tui-1',
              label: 'TUI Worker',
              kind: 'subagent',
              driverId: 'native',
              status: 'running',
              startedAt: Date.now(),
              updatedAt: Date.now(),
            },
          ],
        };
      }
      return {};
    },
  } as unknown as GoodVibesClient;

  return {
    client,
    setState: (next: ClientRuntimeState) => {
      state = next;
      for (const l of stateListeners) l(state);
    },
  };
}

describe('queue grace and accessible ps', () => {
  test('#1: queueDeleteWithGrace tri-state & cancelAndFinish never cancel unrelated active turn T1, preserve intake on unknown/not_found, and only cancel confirmed active turn T2', async () => {
    const dataDir = makeTmpDir('gv-r13-cancel-data-');
    const wsDir = makeTmpDir('gv-r13-cancel-ws-');
    const triggerSigint = (): void => { process.emit('SIGINT', 'SIGINT'); };
    const daemon = startR13CancelDaemon(dataDir, wsDir, triggerSigint);
    const journal = new NativeConversationIntakeJournal(join(dataDir, 'headless-intake-journal.json'));
    const binding: IntakeBinding = validateIntakeBinding({
      endpoint: daemon.url,
      projectId: basename(wsDir) || 'workspace',
      workspace: wsDir,
      principalId: process.env['USER']?.trim() || process.env['USERNAME']?.trim() || 'owner',
    });

    const clearJournal = (): void => {
      const rec = journal.get(binding);
      if (rec) journal.remove(binding, rec.command.requestId, rec.command.inputId);
    };

    try {
      // (A) `queue.delete` RPC error -> 'unknown' (sendResolved path): NEVER calls `turn.cancel` or `session.detail`, preserves intake journal!
      daemon.setMode('queue-delete-rpc-error');
      daemon.resetCounts();
      const codeA = await runCli({
        argv: ['run', 'queued prompt rpc error', '--timeout', '35ms', '--output=json'],
        cwd: wsDir,
        stdout: () => {},
        stderr: () => {},
        standaloneDaemonOptions: { dataDir },
      });
      expect(codeA).toBe(124);
      expect(daemon.getCounts()).toEqual({ queueDeleteCalls: 1, sessionDetailCalls: 0, turnCancelCalls: 0 });
      expect(journal.get(binding)?.state).toBe('processing');
      clearJournal();

      // (B) `queue.delete` RPC error -> 'unknown' (!sendResolved path via SIGINT before ack): NEVER calls `turn.cancel`, preserves intake journal!
      daemon.setMode('queue-delete-rpc-error-before-send-resolved');
      daemon.resetCounts();
      const codeB = await runCli({
        argv: ['run', 'queued prompt sigint race', '--output=json'],
        cwd: wsDir,
        stdout: () => {},
        stderr: () => {},
        standaloneDaemonOptions: { dataDir },
      });
      expect(codeB).toBe(130);
      expect(daemon.getCounts()).toEqual({ queueDeleteCalls: 1, sessionDetailCalls: 0, turnCancelCalls: 0 });
      expect(journal.get(binding)?.state).toBe('processing');
      clearJournal();

      // (C) `queue.delete` -> 'not_found', `session.detail` fails: NEVER calls `turn.cancel`, preserves intake journal!
      daemon.setMode('queue-delete-not-found-detail-fails');
      daemon.resetCounts();
      const codeC = await runCli({
        argv: ['run', 'queued detail fail', '--timeout', '35ms', '--output=json'],
        cwd: wsDir,
        stdout: () => {},
        stderr: () => {},
        standaloneDaemonOptions: { dataDir },
      });
      expect(codeC).toBe(124);
      expect(daemon.getCounts()).toEqual({ queueDeleteCalls: 1, sessionDetailCalls: 1, turnCancelCalls: 0 });
      expect(journal.get(binding)?.state).toBe('processing');
      clearJournal();

      // (D) `queue.delete` -> 'not_found', `session.detail` shows unrelated active turn T1 & item still in `queued`: NEVER calls `turn.cancel`, preserves intake journal!
      daemon.setMode('queue-delete-not-found-still-queued-t1-active');
      daemon.resetCounts();
      const codeD = await runCli({
        argv: ['run', 'queued still present', '--timeout', '35ms', '--output=json'],
        cwd: wsDir,
        stdout: () => {},
        stderr: () => {},
        standaloneDaemonOptions: { dataDir },
      });
      expect(codeD).toBe(124);
      expect(daemon.getCounts()).toEqual({ queueDeleteCalls: 1, sessionDetailCalls: 1, turnCancelCalls: 0 });
      expect(journal.get(binding)?.state).toBe('processing');
      clearJournal();

      // (E) `queue.delete` -> 'not_found', `session.detail` shows itemId was dequeued as `T2` while `T1` is active:
      //     NEVER calls `turn.cancel`, promotes `turnId: 'T2'` into intake journal so `--intake-resume` reconciles by `T2`!
      daemon.setMode('queue-delete-not-found-dequeued-t2-not-active-t1-active');
      daemon.resetCounts();
      const codeE = await runCli({
        argv: ['run', 'queued promoted t2 while t1 active', '--timeout', '35ms', '--output=json'],
        cwd: wsDir,
        stdout: () => {},
        stderr: () => {},
        standaloneDaemonOptions: { dataDir },
      });
      expect(codeE).toBe(124);
      expect(daemon.getCounts()).toEqual({ queueDeleteCalls: 1, sessionDetailCalls: 1, turnCancelCalls: 0 });
      const recE = journal.get(binding);
      expect(recE).toBeDefined();
      expect(recE!.state).toBe('turn');
      expect(recE!.turnId).toBe('T2');
      expect(recE!.execution).toEqual({ sourceRevision: 1, target: 'T2' });
      clearJournal();

      // (F) `queue.delete` -> 'not_found', `session.detail` confirms itemId is NOT in `queued` and NOT in `messages` while T1 is active:
      //     already deleted -> returns true WITHOUT calling `turn.cancel` and clears intake journal!
      daemon.setMode('queue-delete-not-found-already-gone-t1-active');
      daemon.resetCounts();
      const codeF = await runCli({
        argv: ['run', 'queued already deleted elsewhere', '--timeout', '35ms', '--output=json'],
        cwd: wsDir,
        stdout: () => {},
        stderr: () => {},
        standaloneDaemonOptions: { dataDir },
      });
      expect(codeF).toBe(124);
      expect(daemon.getCounts()).toEqual({ queueDeleteCalls: 1, sessionDetailCalls: 1, turnCancelCalls: 0 });
      expect(journal.get(binding)).toBeUndefined();

      // (G) `queue.delete` -> 'not_found', `session.detail` confirms our itemId IS active turn `T2` -> `turn.cancel` IS called!
      //     When `turn.cancel` returns `cancelled: true`, intake journal is cleared.
      daemon.setMode('queue-delete-not-found-dequeued-t2-active-cancel-true');
      daemon.resetCounts();
      const codeG = await runCli({
        argv: ['run', 'queued confirmed t2 active cancel true', '--timeout', '35ms', '--output=json'],
        cwd: wsDir,
        stdout: () => {},
        stderr: () => {},
        standaloneDaemonOptions: { dataDir },
      });
      expect(codeG).toBe(124);
      expect(daemon.getCounts()).toEqual({ queueDeleteCalls: 1, sessionDetailCalls: 1, turnCancelCalls: 1 });
      expect(journal.get(binding)).toBeUndefined();

      // (H) Confirmed `T2` active, `turn.cancel` returns `cancelled: false`: promotes `turnId: 'T2'` and preserves intake journal!
      daemon.setMode('queue-delete-not-found-dequeued-t2-active-cancel-false');
      daemon.resetCounts();
      const codeH = await runCli({
        argv: ['run', 'queued confirmed t2 active cancel false', '--timeout', '35ms', '--output=json'],
        cwd: wsDir,
        stdout: () => {},
        stderr: () => {},
        standaloneDaemonOptions: { dataDir },
      });
      expect(codeH).toBe(124);
      expect(daemon.getCounts()).toEqual({ queueDeleteCalls: 1, sessionDetailCalls: 1, turnCancelCalls: 1 });
      const recH = journal.get(binding);
      expect(recH).toBeDefined();
      expect(recH!.state).toBe('turn');
      expect(recH!.turnId).toBe('T2');
      clearJournal();
    } finally {
      daemon.stop();
    }
  });

  test('#2: goodvibes ps --accessible/--no-color/--watch --accessible and inline /agent & /fleet under --no-color emit zero ANSI escape codes', async () => {
    const dataDir = makeTmpDir('gv-r13-ansi-data-');
    const wsDir = makeTmpDir('gv-r13-ansi-ws-');
    const daemon = startR13FleetAndSetupDaemon(dataDir, wsDir);

    try {
      // (A) `goodvibes ps --accessible`
      let outPsAcc = '';
      const codePsAcc = await runCli({
        argv: ['ps', '--accessible'],
        cwd: wsDir,
        stdout: (s) => { outPsAcc += s; },
        stderr: () => {},
        standaloneDaemonOptions: { dataDir },
      });
      expect(codePsAcc).toBe(0);
      expect(outPsAcc).toContain('Alpha Worker');
      expect(outPsAcc).not.toContain('\x1b');

      // (B) `goodvibes ps --no-color`
      let outPsNoColor = '';
      const codePsNoColor = await runCli({
        argv: ['ps', '--no-color'],
        cwd: wsDir,
        stdout: (s) => { outPsNoColor += s; },
        stderr: () => {},
        standaloneDaemonOptions: { dataDir },
      });
      expect(codePsNoColor).toBe(0);
      expect(outPsNoColor).toContain('Alpha Worker');
      expect(outPsNoColor).not.toContain('\x1b');

      // (C) `goodvibes ps --watch --accessible` on a TTY with live `fleet.upserted` redraw -> zero `\x1b` (no `\x1b[2J\x1b[H`!)
      let outWatchAcc = '';
      let emittedUpdate = false;
      const codeWatchAcc = await runCli({
        argv: ['ps', '--watch', '--accessible', '--timeout', '400ms'],
        cwd: wsDir,
        isTty: true,
        stdout: (s) => {
          outWatchAcc += s;
          if (!emittedUpdate && outWatchAcc.includes('Alpha Worker')) {
            emittedUpdate = true;
            queueMicrotask(() => daemon.emitFleetUpdate('Alpha Worker Updated'));
          } else if (outWatchAcc.includes('Alpha Worker Updated')) {
            queueMicrotask(() => { process.emit('SIGINT', 'SIGINT'); });
          }
        },
        stderr: () => {},
        standaloneDaemonOptions: { dataDir },
      });
      expect(codeWatchAcc).toBe(0);
      expect(outWatchAcc).toContain('Alpha Worker Updated');
      expect(outWatchAcc).not.toContain('\x1b');

      // (D) Inline TUI `/agent` and `/fleet` under `--no-color` emit zero SGR/color ANSI codes, and under `--accessible` emit zero `\x1b` at all
      const inlineDataDir = makeTmpDir('gv-r13-inline-nocolor-data-');
      const stdin = new PassThrough();
      let inlineOut = '';
      const inlinePromise = runCli({
        argv: ['--inline', '--no-color', '--quiet'],
        cwd: wsDir,
        isTty: true,
        stdin,
        stdout: (s) => { inlineOut += s; },
        stderr: () => {},
        standaloneDaemonOptions: { dataDir: inlineDataDir, port: 0, customDrivers: [createNoopDriver()] },
      });
      stdin.write('/agent\n/fleet\n/quit\n');
      stdin.end();
      const inlineCode = await inlinePromise;
      expect(inlineCode).toBe(0);
      expect(inlineOut).toContain('Agent / Autonomy & Fleet Cockpit');
      expect(inlineOut).not.toMatch(/\x1b\[[0-9;:]*m/);
      expect(inlineOut.replaceAll('\x1b[?2026h', '').replaceAll('\x1b[?2026l', '')).not.toContain('\x1b');

      const accInlineDataDir = makeTmpDir('gv-r13-inline-acc-data-');
      const accInlineStdin = new PassThrough();
      let accInlineOut = '';
      const accInlinePromise = runCli({
        argv: ['--accessible', '--quiet'],
        cwd: wsDir,
        isTty: true,
        stdin: accInlineStdin,
        stdout: (s) => { accInlineOut += s; },
        stderr: () => {},
        standaloneDaemonOptions: { dataDir: accInlineDataDir, port: 0, customDrivers: [createNoopDriver()] },
      });
      accInlineStdin.write('/agent\n/fleet\n/quit\n');
      accInlineStdin.end();
      const accInlineCode = await accInlinePromise;
      expect(accInlineCode).toBe(0);
      expect(accInlineOut).toContain('Agent / Autonomy & Fleet Cockpit');
      expect(accInlineOut).not.toContain('\x1b');

      // (E) Verify `SlashCommandContext.getTheme` wired in `session-loop.ts` (`io.getTheme`) renders `/agent` & `/fleet` with zero `\x1b` under `NO_COLOR`
      const tuiDataDir = makeTmpDir('gv-r13-tui-theme-data-');
      const sess: SessionRecord = {
        id: 'sess-r13-tui',
        projectId: 'proj-r13',
        title: 'TUI Theme Session',
        driverId: 'native',
        model: 'gpt-5',
        status: 'idle',
        activeTurnId: null,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      const harness = makeHarnessClient({
        ...createInitialClientState(),
        sessions: [sess],
        messagesBySession: { [sess.id]: [] },
      });
      const commands = createBuiltinSlashCommands();
      const slashMap = buildSlashCommandMap(commands);
      let fleetOutput = '';
      let agentOutput = '';
      let resolveAgentDone!: () => void;
      const agentDone = new Promise<void>((r) => { resolveAgentDone = r; });
      let resolveFleetDone!: () => void;
      const fleetDone = new Promise<void>((r) => { resolveFleetDone = r; });
      let ctrl: FullScreenTuiController | undefined;
      let resolveReady!: () => void;
      const ready = new Promise<void>((r) => { resolveReady = r; });

      const loopPromise = runFullScreenTuiSession({
        client: harness.client,
        cwd: wsDir,
        dataDir: tuiDataDir,
        cliVersion: '4.0.0-test',
        initialSession: sess,
        initialAgentPaneOpen: false,
        initialThemeId: 'goodvibes-dark',
        initialModeOverride: undefined,
        noColor: true,
        quiet: true,
        verbose: false,
        toolCount: 1,
        initialHistory: [],
        commands,
        slashMap,
        getEffectiveTheme: (tid) => resolveTuiTheme(tid, { NO_COLOR: '1' }),
        executeLine: async (line, io) => {
          const cmdName = line.trim().slice(1);
          const cmd = slashMap.get(cmdName);
          if (cmd) {
            await cmd.run([], {
              client: harness.client,
              sessionId: io.getSessionId(),
              projectId: 'proj-r13',
              cwd: wsDir,
              dataDir: tuiDataDir,
              nextCheckpointNum: () => 1,
              write: (txt) => {
                if (cmdName === 'fleet') fleetOutput += txt;
                if (cmdName === 'agent') agentOutput += txt;
              },
              toggleAgentPane: () => {
                const next = !io.getAgentPaneOpen();
                io.setAgentPaneOpen(next);
                return next;
              },
              setSessionId: io.setSessionId,
              getTheme: io.getTheme,
              setTheme: io.setThemeId,
              exit: io.exitTui,
            });
            if (cmdName === 'agent') resolveAgentDone();
            if (cmdName === 'fleet') resolveFleetDone();
          }
        },
        writeStdout: () => {},
        getSize: () => ({ cols: 100, rows: 30 }),
        subscribeStdin: () => () => {},
        paletteProbeTimeoutMs: 5,
        onReadyController: (c) => { ctrl = c; resolveReady(); },
      });

      await ready;
      ctrl!.feedInput('\x0b');
      ctrl!.feedInput('/agent');
      ctrl!.feedInput('\r');
      await agentDone;
      ctrl!.feedInput('\x0b');
      ctrl!.feedInput('/fleet');
      ctrl!.feedInput('\r');
      await fleetDone;
      ctrl!.exit();
      await loopPromise;
      expect(agentOutput).toContain('TUI Worker');
      expect(agentOutput).not.toContain('\x1b');
      expect(fleetOutput).toContain('TUI Worker');
      expect(fleetOutput).not.toContain('\x1b');
    } finally {
      daemon.stop();
    }
  });

  test('#3: goodvibes setup --accessible processes multi-line single-chunk stdin cleanly and standalone accessible & non-accessible pickers cancel cleanly on SIGINT', async () => {
    const dataDir = makeTmpDir('gv-r13-setup-data-');
    const wsDir = makeTmpDir('gv-r13-setup-ws-');
    const daemon = startR13FleetAndSetupDaemon(dataDir, wsDir);

    try {
      // (A) Single-chunk `"2\n2\n"` fed to `goodvibes setup --accessible` completes BOTH driver (2=codex) AND permission mode (2=ask) cleanly!
      const stdin = new PassThrough();
      stdin.write('2\n2\n');
      stdin.end();
      let setupOut = '';
      const beforeSigint = process.listenerCount('SIGINT');
      const beforeSigterm = process.listenerCount('SIGTERM');
      const code = await runCli({
        argv: ['setup', '--accessible'],
        cwd: wsDir,
        isTty: true,
        stdin,
        stdout: (s) => { setupOut += s; },
        stderr: () => {},
        standaloneDaemonOptions: { dataDir },
      });
      expect(code).toBe(0);
      expect(daemon.getState()).toEqual({ defaultDriver: 'codex', permissionMode: 'ask' });
      expect(setupOut).toContain('GoodVibes Quick Setup (1/2)');
      expect(setupOut).toContain('GoodVibes Quick Setup (2/2)');
      expect(setupOut).not.toContain('\x1b');
      expect(process.listenerCount('SIGINT')).toBe(beforeSigint);
      expect(process.listenerCount('SIGTERM')).toBe(beforeSigterm);

      // (B) Standalone accessible `runInteractivePicker` cancels cleanly on `SIGINT` and detaches signal listeners
      const accStdin = new PassThrough();
      const accBeforeSigint = process.listenerCount('SIGINT');
      const accBeforeSigterm = process.listenerCount('SIGTERM');
      let accOut = '';
      const accPickerPromise = runInteractivePicker({
        title: 'Accessible Signal Test',
        items: [{ id: 'one', label: 'First Option' }],
        out: (s) => { accOut += s; },
        accessible: true,
        stdin: accStdin,
      });
      expect(accOut).toContain('Enter number or filter text (blank to cancel): ');
      process.emit('SIGINT', 'SIGINT');
      const accChoice = await accPickerPromise;
      expect(accChoice).toBeNull();
      expect(process.listenerCount('SIGINT')).toBe(accBeforeSigint);
      expect(process.listenerCount('SIGTERM')).toBe(accBeforeSigterm);
      accStdin.end();

      // (C) Non-accessible interactive `runInteractivePicker` cancels cleanly on `SIGINT` and detaches signal listeners
      const origStdinTtyDesc = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
      const origStdoutTtyDesc = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
      const origSetRawMode = (process.stdin as { setRawMode?: (mode: boolean) => unknown }).setRawMode;
      const origTerm = process.env['TERM'];
      const nonAccBeforeSigint = process.listenerCount('SIGINT');
      const nonAccBeforeSigterm = process.listenerCount('SIGTERM');
      try {
        process.env['TERM'] = 'xterm-256color';
        Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
        Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
        (process.stdin as { setRawMode?: (mode: boolean) => unknown }).setRawMode = () => process.stdin;

        let nonAccOut = '';
        const nonAccPickerPromise = runInteractivePicker({
          title: 'Interactive Signal Test',
          items: [{ id: 'alpha', label: 'Alpha' }],
          out: (s) => { nonAccOut += s; },
          theme: resolveTuiTheme('plain', { NO_COLOR: '1' }),
          accessible: false,
        });
        expect(nonAccOut).toContain('Interactive Signal Test');
        process.emit('SIGINT', 'SIGINT');
        const nonAccChoice = await nonAccPickerPromise;
        expect(nonAccChoice).toBeNull();
        expect(process.listenerCount('SIGINT')).toBe(nonAccBeforeSigint);
        expect(process.listenerCount('SIGTERM')).toBe(nonAccBeforeSigterm);
      } finally {
        if (origTerm === undefined) delete process.env['TERM'];
        else process.env['TERM'] = origTerm;
        if (origStdinTtyDesc) Object.defineProperty(process.stdin, 'isTTY', origStdinTtyDesc);
        else delete (process.stdin as { isTTY?: boolean }).isTTY;
        if (origStdoutTtyDesc) Object.defineProperty(process.stdout, 'isTTY', origStdoutTtyDesc);
        else delete (process.stdout as { isTTY?: boolean }).isTTY;
        if (origSetRawMode !== undefined) {
          (process.stdin as { setRawMode?: (mode: boolean) => unknown }).setRawMode = origSetRawMode;
        } else {
          delete (process.stdin as { setRawMode?: (mode: boolean) => unknown }).setRawMode;
        }
        process.stdin.pause();
      }
    } finally {
      daemon.stop();
    }
  });

  test('#4: validateJournalRecord strictly validates all fields without spreading raw, and validateIntakeBinding rejects control chars and avoids key collisions', () => {
    const validBinding: IntakeBinding = {
      endpoint: 'http://127.0.0.1:4878',
      projectId: 'proj-r13',
      workspace: '/tmp/ws-r13',
      principalId: 'owner',
    };
    const baseRaw = {
      binding: validBinding,
      command: { requestId: 'req-1', inputId: 'inp-1', text: 'hello' },
      state: 'turn',
      sessionId: 'sess-1',
      turnId: 'turn-1',
      updatedAt: '2026-12-13T00:00:00.000Z',
    };

    // (A) Reject invalid field types & values
    const invalidCases: ReadonlyArray<{ label: string; record: Record<string, unknown> }> = [
      { label: 'string settled', record: { ...baseRaw, settled: 'false' } },
      { label: 'invalid stage', record: { ...baseRaw, stage: 'not-a-stage' } },
      { label: 'invalid route', record: { ...baseRaw, route: 'not-a-route' } },
      { label: 'numeric reason', record: { ...baseRaw, reason: 42 } },
      { label: 'invalid delivery', record: { ...baseRaw, delivery: 'local' } },
      { label: 'non-string hostedSource', record: { ...baseRaw, hostedSource: 123 } },
      { label: 'zero execution.sourceRevision', record: { ...baseRaw, execution: { sourceRevision: 0, target: 'turn-1' } } },
      { label: 'float execution.sourceRevision', record: { ...baseRaw, execution: { sourceRevision: 1.5, target: 'turn-1' } } },
      { label: 'empty execution.target', record: { ...baseRaw, execution: { sourceRevision: 1, target: '   ' } } },
      { label: 'non-string execution.target', record: { ...baseRaw, execution: { sourceRevision: 1, target: 99 } } },
    ];
    for (const c of invalidCases) {
      expect(() => validateJournalRecord(c.record), c.label).toThrow(NativeIntakeJournalError);
    }

    // (B) Valid record strips unknown/extra keys (proves `raw` is NOT spread!)
    const cleaned = validateJournalRecord({
      ...baseRaw,
      settled: false,
      stage: 'deciding',
      route: 'converse',
      reason: null,
      delivery: 'hosted',
      hostedSource: 'cloud',
      execution: { sourceRevision: 2, target: 'turn-1', extraNested: 'drop-me' },
      rogueExtraField: 'must-not-survive',
    });
    expect(cleaned.settled).toBe(false);
    expect(cleaned.stage).toBe('deciding');
    expect(cleaned.route).toBe('converse');
    expect(cleaned.reason).toBeNull();
    expect(cleaned.delivery).toBe('hosted');
    expect(cleaned.hostedSource).toBe('cloud');
    expect(cleaned.execution).toEqual({ sourceRevision: 2, target: 'turn-1' });
    expect('rogueExtraField' in (cleaned as unknown as Record<string, unknown>)).toBe(false);
    expect('extraNested' in (cleaned.execution as unknown as Record<string, unknown>)).toBe(false);

    // (C) `validateIntakeBinding` rejects control chars (`\0`, `\n`, `\x1f`, `\x7f`) across all 4 fields
    expect(() => validateIntakeBinding({ ...validBinding, endpoint: 'http://127.0.0.1:4878/a\0b' })).toThrow(NativeIntakeJournalError);
    expect(() => validateIntakeBinding({ ...validBinding, projectId: 'proj\0evil' })).toThrow(NativeIntakeJournalError);
    expect(() => validateIntakeBinding({ ...validBinding, workspace: '/tmp/ws\ninjected' })).toThrow(NativeIntakeJournalError);
    expect(() => validateIntakeBinding({ ...validBinding, principalId: 'owner\x7f' })).toThrow(NativeIntakeJournalError);

    // (D) Distinct bindings with tricky delimiters never collide in `NativeConversationIntakeJournal`
    const jDir = makeTmpDir('gv-r13-journal-');
    const journal = new NativeConversationIntakeJournal(join(jDir, 'journal.json'));
    const b1: IntakeBinding = { endpoint: 'http://127.0.0.1:4878', projectId: 'a","b', workspace: 'c', principalId: 'u' };
    const b2: IntakeBinding = { endpoint: 'http://127.0.0.1:4878', projectId: 'a', workspace: 'b","c', principalId: 'u' };
    journal.save(b1, { command: { requestId: 'r1', inputId: 'i1', text: 'first' }, state: 'captured' }, null);
    journal.save(b2, { command: { requestId: 'r2', inputId: 'i2', text: 'second' }, state: 'captured' }, null);
    expect(journal.get(b1)?.command.requestId).toBe('r1');
    expect(journal.get(b2)?.command.requestId).toBe('r2');
  });

  test('#5: canonical PARAMETERIZED_SLASH_COMMANDS is shared by commands.ts, cli.ts, and session-loop.ts so /switch, /rewind, and /login prefill composer instead of running argumentless', async () => {
    // (A) Single canonical set exported from commands.ts and re-exported from cli.ts
    expect(CLI_PARAMETERIZED_SLASH_COMMANDS).toBe(PARAMETERIZED_SLASH_COMMANDS);
    const builtins = createBuiltinSlashCommands();
    const builtinNames = new Set(builtins.map((c) => c.name));
    for (const expected of ['driver', 'mode', 'effort', 'switch', 'rename', 'rewind', 'steer', 'queue', 'search', 'delegate', 'approve', 'deny', 'rollback', 'secret', 'login']) {
      expect(PARAMETERIZED_SLASH_COMMANDS.has(expected)).toBe(true);
      expect(builtinNames.has(expected)).toBe(true);
    }

    // (B) Full-screen TUI (`session-loop.ts`): selecting `/switch`, `/rewind`, and `/login` from Ctrl+K palette prefills composer instead of calling `executeLine`!
    const tuiDataDir = makeTmpDir('gv-r13-param-tui-data-');
    const cwd = makeTmpDir('gv-r13-param-tui-cwd-');
    const sess: SessionRecord = {
      id: 'sess-r13-param',
      projectId: 'proj-r13',
      title: 'Param TUI Session',
      driverId: 'native',
      model: 'gpt-5',
      status: 'idle',
      activeTurnId: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const harness = makeHarnessClient({
      ...createInitialClientState(),
      sessions: [sess],
      messagesBySession: { [sess.id]: [] },
    });
    const slashMap = buildSlashCommandMap(builtins);
    const executedLines: string[] = [];
    let ctrl: FullScreenTuiController | undefined;
    let resolveReady!: () => void;
    const ready = new Promise<void>((r) => { resolveReady = r; });

    const loopPromise = runFullScreenTuiSession({
      client: harness.client,
      cwd,
      dataDir: tuiDataDir,
      cliVersion: '4.0.0-test',
      initialSession: sess,
      initialAgentPaneOpen: false,
      initialThemeId: 'goodvibes-dark',
      initialModeOverride: undefined,
      noColor: true,
      quiet: true,
      verbose: false,
      toolCount: 1,
      initialHistory: [],
      commands: builtins,
      slashMap,
      getEffectiveTheme: (tid) => resolveTuiTheme(tid, { NO_COLOR: '1' }),
      executeLine: async (line) => {
        executedLines.push(line);
      },
      writeStdout: () => {},
      getSize: () => ({ cols: 100, rows: 30 }),
      subscribeStdin: () => () => {},
      paletteProbeTimeoutMs: 5,
      onReadyController: (c) => { ctrl = c; resolveReady(); },
    });

    await ready;
    for (const cmdName of ['switch', 'rewind', 'login'] as const) {
      // Clear composer (Ctrl+U), open palette (Ctrl+K), type `/<cmdName>`, press Enter
      ctrl!.feedInput('\x15');
      ctrl!.feedInput('\x0b');
      ctrl!.feedInput(`/${cmdName}`);
      ctrl!.feedInput('\r');
      await new Promise<void>((r) => { queueMicrotask(() => queueMicrotask(r)); });
      const frame = ctrl!.getLastFrame();
      expect(frame).not.toBeNull();
      const renderedText = frame!.grid.cells.map((row) => row.map((c) => c.char).join('')).join('\n');
      expect(renderedText).toContain(`/${cmdName} `);
    }
    expect(executedLines).toEqual([]);
    ctrl!.exit();
    await loopPromise;

    // (C) Inline TUI (`cli.ts`): `/menu` selecting `/switch` prompts for arguments instead of executing argumentless
    const inlineParamDir = makeTmpDir('gv-r13-param-inline-data-');
    const inlineParamStdin = new PassThrough();
    let inlineParamOut = '';
    const inlineParamPromise = runCli({
      argv: ['--accessible', '--quiet'],
      cwd,
      isTty: true,
      stdin: inlineParamStdin,
      stdout: (s) => { inlineParamOut += s; },
      stderr: () => {},
      standaloneDaemonOptions: { dataDir: inlineParamDir, port: 0, customDrivers: [createNoopDriver()] },
    });
    inlineParamStdin.write('/menu\n/switch\n\n/quit\n');
    inlineParamStdin.end();
    const inlineParamCode = await inlineParamPromise;
    expect(inlineParamCode).toBe(0);
    expect(inlineParamOut).toContain('Arguments for /switch (blank to cancel): ');
    expect(inlineParamOut).not.toContain('Usage: /switch <sessionId>');
  });
});
