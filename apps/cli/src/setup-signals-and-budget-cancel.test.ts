import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { EventEnvelope, FleetNodeRecord, SessionRecord } from '@goodvibes/contracts';
import type { AgentDriver, DriverSession } from '@goodvibes/driver-core';
import { runCli } from './cli.ts';
import {
  NativeConversationIntakeJournal,
  NativeIntakeJournalError,
  VALID_INTAKE_REASONS,
  validateIntakeBinding,
  validateJournalRecord,
  type IntakeBinding,
  type NativeIntakeReason,
} from './intake-journal.ts';
import { runInteractivePicker } from './tui/palette.ts';
import { renderSplashAnsi } from './tui/splash.ts';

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

type R14CancelMode =
  | 'budget-parent-unconfirmed'
  | 'max-turns-unconfirmed'
  | 'budget-child-unconfirmed'
  | 'different-active-turn-t3'
  | 'already-completed-assistant-msg'
  | 'buffered-terminal-before-send-resolved'
  | 'active-turn-t2-confirmed-cancel';

function startR14CancelDaemon(dataDir: string, wsDir: string, triggerSigint: () => void) {
  const token = 'r14-cancel-local-token';
  const sessionId = 'sess-r14-parent';
  const childSessionId = 'sess-r14-child';
  const now = Date.now();
  let mode: R14CancelMode = 'budget-parent-unconfirmed';
  let turnCancelCalls = 0;
  let sessionDetailCalls = 0;
  const cancelledSessionIds: string[] = [];

  const baseSession: SessionRecord = {
    id: sessionId,
    projectId: 'proj-r14',
    title: 'R14 Cancel Test Session',
    driverId: 'native',
    model: 'gpt-5',
    status: 'idle',
    activeTurnId: null,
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
            projects: [{ id: 'proj-r14', name: basename(wsDir) || 'workspace', path: wsDir, createdAt: now, updatedAt: now }],
            sessions: [baseSession],
            approvals: [],
            fleet: [],
            previews: [],
          });
          return;
        }
        if (msg.method === 'project.upsert') {
          replyOk({ id: 'proj-r14', name: basename(wsDir) || 'workspace', path: wsDir, createdAt: now, updatedAt: now });
          return;
        }
        if (msg.method === 'session.create') {
          replyOk(baseSession);
          return;
        }
        if (msg.method === 'turn.send') {
          if (mode === 'buffered-terminal-before-send-resolved') {
            // Emit `turn.completed` for T2 BEFORE `turn.send` resolves, then trigger SIGINT!
            emitEvent({
              seq: 10,
              eventId: 'ev-r14-term-1',
              ts: Date.now(),
              sessionId,
              event: {
                type: 'turn.completed',
                sessionId,
                turnId: 'T2',
                content: 'completed before sigint',
                assistantMessageId: 'asst-r14-buf-1',
              },
            });
            queueMicrotask(() => {
              triggerSigint();
              queueMicrotask(() => {
                replyOk({ queued: false, messageId: 'msg-r14-buf', turnId: 'T2' });
              });
            });
            return;
          }

          replyOk({ queued: false, messageId: 'msg-r14-1', turnId: 'T2' });

          queueMicrotask(() => {
            if (mode === 'budget-parent-unconfirmed' || mode === 'different-active-turn-t3' || mode === 'already-completed-assistant-msg' || mode === 'active-turn-t2-confirmed-cancel') {
              emitEvent({
                seq: 11,
                eventId: 'ev-r14-usage-parent',
                ts: Date.now(),
                sessionId,
                event: {
                  type: 'turn.usage',
                  sessionId,
                  turnId: 'T2',
                  usage: { inputTokens: 1000, outputTokens: 500, costUsd: 5.0 },
                },
              });
            } else if (mode === 'max-turns-unconfirmed') {
              emitEvent({
                seq: 12,
                eventId: 'ev-r14-tc-1',
                ts: Date.now(),
                sessionId,
                event: {
                  type: 'turn.tool_call',
                  sessionId,
                  turnId: 'T2',
                  tool: { callId: 'call-1', toolName: 'read', label: 'read', status: 'running', startedAt: now },
                },
              });
              emitEvent({
                seq: 13,
                eventId: 'ev-r14-tr-1',
                ts: Date.now(),
                sessionId,
                event: {
                  type: 'turn.tool_result',
                  sessionId,
                  turnId: 'T2',
                  callId: 'call-1',
                  status: 'done',
                  detail: 'ok',
                  finishedAt: now,
                },
              });
              emitEvent({
                seq: 14,
                eventId: 'ev-r14-tc-2',
                ts: Date.now(),
                sessionId,
                event: {
                  type: 'turn.tool_call',
                  sessionId,
                  turnId: 'T2',
                  tool: { callId: 'call-2', toolName: 'read', label: 'read', status: 'running', startedAt: now },
                },
              });
            } else if (mode === 'budget-child-unconfirmed') {
              emitEvent({
                seq: 15,
                eventId: 'ev-r14-child-created',
                ts: Date.now(),
                sessionId: childSessionId,
                event: {
                  type: 'session.created',
                  session: {
                    id: childSessionId,
                    projectId: 'proj-r14',
                    parentSessionId: sessionId,
                    title: 'Delegated child',
                    driverId: 'native',
                    model: 'gpt-5',
                    status: 'running',
                    activeTurnId: 'CT1',
                    createdAt: now,
                    updatedAt: now,
                  },
                },
              });
              emitEvent({
                seq: 16,
                eventId: 'ev-r14-child-usage',
                ts: Date.now(),
                sessionId: childSessionId,
                event: {
                  type: 'turn.usage',
                  sessionId: childSessionId,
                  turnId: 'CT1',
                  usage: { inputTokens: 2000, outputTokens: 1000, costUsd: 9.0 },
                },
              });
            }
          });
          return;
        }
        if (msg.method === 'session.detail') {
          sessionDetailCalls += 1;
          if (mode === 'different-active-turn-t3') {
            replyOk({
              cursor: 20,
              session: { ...baseSession, status: 'running', activeTurnId: 'T3' },
              messages: [],
              queued: [],
              checkpoints: [],
            });
            return;
          }
          if (mode === 'already-completed-assistant-msg') {
            replyOk({
              cursor: 20,
              session: { ...baseSession, status: 'idle', activeTurnId: null },
              messages: [
                {
                  id: 'asst-r14-t2',
                  sessionId,
                  turnId: 'T2',
                  role: 'assistant',
                  content: 'Already finished T2 reply',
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
          replyOk({
            cursor: 20,
            session: { ...baseSession, status: 'running', activeTurnId: 'T2' },
            messages: [],
            queued: [],
            checkpoints: [],
          });
          return;
        }
        if (msg.method === 'turn.cancel') {
          turnCancelCalls += 1;
          if (typeof msg.params?.['sessionId'] === 'string') {
            cancelledSessionIds.push(msg.params['sessionId']);
          }
          if (mode === 'active-turn-t2-confirmed-cancel') {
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
    setMode: (next: R14CancelMode) => { mode = next; },
    resetCounts: () => {
      turnCancelCalls = 0;
      sessionDetailCalls = 0;
      cancelledSessionIds.length = 0;
    },
    getCounts: () => ({ turnCancelCalls, sessionDetailCalls, cancelledSessionIds: [...cancelledSessionIds] }),
    stop: () => { server.stop(true); },
  };
}

function startR14UiDaemon(dataDir: string, wsDir: string) {
  const token = 'r14-ui-local-token';
  const now = Date.now();
  let defaultDriver = 'native';
  let permissionMode = 'jev-decides';

  const maliciousFleet: FleetNodeRecord[] = [
    {
      id: 'node-\x1b]0;pwn\x07\u202e1\nSPOOF_ID',
      label: '\x1b[31mEvil\x1b[0m\x1b]52;c;YWJj\x07\u202eWorker\nFAKE_NODE_ROW',
      kind: 'subagent',
      isBackgroundService: false,
      driverId: 'native\x1b[32m\nFAKE_DRV' as FleetNodeRecord['driverId'],
      status: 'running\x1b[31m\nFAKE_STAT' as FleetNodeRecord['status'],
      sessionId: 'sess-\x1b]8;;javascript:alert(1)\x07\u202e1\nFAKE_SESS',
      updatedAt: now,
    },
  ];

  const maliciousSessions: SessionRecord[] = [
    {
      id: 'sess-\x1b]0;title\x07\u202e1\nFAKE_SESS_LINE',
      projectId: 'proj-r14-ui',
      title: '\x1b[31mRedTitle\x1b[0m\u202e\nFAKE_SESSION_ROW',
      driverId: 'native\x1b[33m\nFAKE' as SessionRecord['driverId'],
      model: 'gpt-5',
      status: 'idle\x1b[35m\nFAKE' as SessionRecord['status'],
      activeTurnId: null,
      createdAt: now,
      updatedAt: now,
    },
  ];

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
        if (msg.method === 'shell.snapshot') {
          replyOk({
            cursor: 1,
            permissionMode,
            autonomyLevel: 'medium',
            defaultDriver,
            providerDrivers: {},
            drivers: [],
            projects: [{ id: 'proj-r14-ui', name: basename(wsDir) || 'workspace', path: wsDir, createdAt: now, updatedAt: now }],
            sessions: maliciousSessions,
            approvals: [],
            fleet: maliciousFleet,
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
        if (msg.method === 'drivers.setDefault' && typeof msg.params?.['driverId'] === 'string') {
          defaultDriver = msg.params['driverId'];
          replyOk({ ok: true });
          return;
        }
        if (msg.method === 'permissions.setMode' && typeof msg.params?.['mode'] === 'string') {
          permissionMode = msg.params['mode'];
          replyOk({ ok: true });
          return;
        }
        if (msg.method === 'fleet.list') {
          replyOk({ nodes: maliciousFleet });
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
    stop: () => { server.stop(true); },
  };
}

function withSimulatedTty<T>(fn: () => Promise<T>): Promise<T> {
  const origStdinTtyDesc = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  const origStdoutTtyDesc = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  const origSetRawMode = (process.stdin as { setRawMode?: (mode: boolean) => unknown }).setRawMode;
  const origTerm = process.env['TERM'];
  process.env['TERM'] = 'xterm-256color';
  Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
  Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
  (process.stdin as { setRawMode?: (mode: boolean) => unknown }).setRawMode = () => process.stdin;
  return fn().finally(() => {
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
  });
}

describe('setup signals and budget cancel', () => {
  test('#1: cancelAndFinish preserves intake on unconfirmed budget/max-turns cancels and cancelTurnIfStillActive never cancels unrelated T3 or already-completed T2', async () => {
    const dataDir = makeTmpDir('gv-r14-cancel-data-');
    const wsDir = makeTmpDir('gv-r14-cancel-ws-');
    const triggerSigint = (): void => {
      process.emit('SIGINT', 'SIGINT');
    };
    const daemon = startR14CancelDaemon(dataDir, wsDir, triggerSigint);
    const journal = new NativeConversationIntakeJournal(join(dataDir, 'headless-intake-journal.json'));
    const principal = process.env['USER']?.trim() || process.env['USERNAME']?.trim() || 'owner';
    const binding: IntakeBinding = validateIntakeBinding({
      endpoint: daemon.url,
      projectId: basename(wsDir) || 'workspace',
      workspace: wsDir,
      principalId: principal,
    });

    const clearJournal = (): void => {
      const rec = journal.get(binding);
      if (rec) journal.remove(binding, rec.command.requestId, rec.command.inputId);
    };

    try {
      // (A) Parent `--max-budget-usd` unconfirmed cancel (`cancelled: false`) preserves intake record
      daemon.setMode('budget-parent-unconfirmed');
      daemon.resetCounts();
      let outA = '';
      const codeA = await runCli({
        argv: ['run', 'budget parent prompt', '--max-budget-usd', '1', '--output=json'],
        cwd: wsDir,
        stdout: (s) => { outA += s; },
        stderr: () => {},
        standaloneDaemonOptions: { dataDir },
      });
      expect(codeA).toBe(3);
      expect(JSON.parse(outA)).toMatchObject({ ok: false, stopReason: 'budget_exceeded' });
      expect(daemon.getCounts().turnCancelCalls).toBe(1);
      expect(journal.get(binding)).toBeDefined();
      expect(journal.get(binding)?.turnId).toBe('T2');
      clearJournal();

      // (B) Parent `--max-turns` unconfirmed cancel (`cancelled: false`) preserves intake record
      daemon.setMode('max-turns-unconfirmed');
      daemon.resetCounts();
      let outB = '';
      const codeB = await runCli({
        argv: ['run', 'max turns prompt', '--max-turns', '1', '--output=json'],
        cwd: wsDir,
        stdout: (s) => { outB += s; },
        stderr: () => {},
        standaloneDaemonOptions: { dataDir },
      });
      expect(codeB).toBe(1);
      expect(JSON.parse(outB)).toMatchObject({ ok: false, stopReason: 'max_turns' });
      expect(daemon.getCounts().turnCancelCalls).toBe(1);
      expect(journal.get(binding)).toBeDefined();
      expect(journal.get(binding)?.turnId).toBe('T2');
      clearJournal();

      // (C) Child `--max-budget-usd` unconfirmed cancel preserves intake record
      daemon.setMode('budget-child-unconfirmed');
      daemon.resetCounts();
      let outC = '';
      const codeC = await runCli({
        argv: ['run', 'budget child prompt', '--max-budget-usd', '1', '--output=json'],
        cwd: wsDir,
        stdout: (s) => { outC += s; },
        stderr: () => {},
        standaloneDaemonOptions: { dataDir },
      });
      expect(codeC).toBe(3);
      expect(JSON.parse(outC)).toMatchObject({ ok: false, stopReason: 'budget_exceeded' });
      expect(daemon.getCounts().turnCancelCalls).toBe(1);
      expect(journal.get(binding)).toBeDefined();
      expect(journal.get(binding)?.turnId).toBe('T2');
      clearJournal();

      // (D) `cancelTurnIfStillActive` sees `session.detail.session.activeTurnId === 'T3' !== 'T2'`:
      //     MUST NOT call `turn.cancel` (protects unrelated turn T3) and MUST preserve intake record!
      daemon.setMode('different-active-turn-t3');
      daemon.resetCounts();
      const codeD = await runCli({
        argv: ['run', 'do not kill T3', '--max-budget-usd', '1', '--output=json'],
        cwd: wsDir,
        stdout: () => {},
        stderr: () => {},
        standaloneDaemonOptions: { dataDir },
      });
      expect(codeD).toBe(3);
      expect(daemon.getCounts().sessionDetailCalls).toBe(1);
      expect(daemon.getCounts().turnCancelCalls).toBe(0);
      expect(journal.get(binding)).toBeDefined();
      expect(journal.get(binding)?.turnId).toBe('T2');
      clearJournal();

      // (E) `cancelTurnIfStillActive` sees `activeTurnId === null` AND assistant message for `T2`:
      //     MUST NOT call `turn.cancel` and MUST preserve intake record for `--intake-resume`!
      daemon.setMode('already-completed-assistant-msg');
      daemon.resetCounts();
      const codeE = await runCli({
        argv: ['run', 'already completed T2', '--max-budget-usd', '1', '--output=json'],
        cwd: wsDir,
        stdout: () => {},
        stderr: () => {},
        standaloneDaemonOptions: { dataDir },
      });
      expect(codeE).toBe(3);
      expect(daemon.getCounts().sessionDetailCalls).toBe(1);
      expect(daemon.getCounts().turnCancelCalls).toBe(0);
      expect(journal.get(binding)).toBeDefined();
      expect(journal.get(binding)?.turnId).toBe('T2');
      clearJournal();

      // (F) `bufferedEnvelopes` already has `turn.completed` for `T2` before `sendResolved`:
      //     MUST NOT call `turn.cancel` (or even `session.detail`) and MUST preserve intake record!
      daemon.setMode('buffered-terminal-before-send-resolved');
      daemon.resetCounts();
      const codeF = await runCli({
        argv: ['run', 'buffered terminal event', '--output=json'],
        cwd: wsDir,
        stdout: () => {},
        stderr: () => {},
        standaloneDaemonOptions: { dataDir },
      });
      expect(codeF).toBe(130);
      expect(daemon.getCounts().sessionDetailCalls).toBe(0);
      expect(daemon.getCounts().turnCancelCalls).toBe(0);
      expect(journal.get(binding)).toBeDefined();
      expect(journal.get(binding)?.turnId).toBe('T2');
      clearJournal();

      // (G) Positive control: `activeTurnId === 'T2'` and `turn.cancel -> { ok: true, cancelled: true }`:
      //     calls `turn.cancel` once AND removes intake record cleanly!
      daemon.setMode('active-turn-t2-confirmed-cancel');
      daemon.resetCounts();
      const codeG = await runCli({
        argv: ['run', 'confirmed cancel T2', '--max-budget-usd', '1', '--output=json'],
        cwd: wsDir,
        stdout: () => {},
        stderr: () => {},
        standaloneDaemonOptions: { dataDir },
      });
      expect(codeG).toBe(3);
      expect(daemon.getCounts().sessionDetailCalls).toBe(1);
      expect(daemon.getCounts().turnCancelCalls).toBe(1);
      expect(journal.get(binding)).toBeUndefined();
    } finally {
      daemon.stop();
    }
  });

  test('#2: non-accessible goodvibes setup aborts cleanly on SIGINT, SIGTERM, and Ctrl+C (skips Step 2, exits 130, omits summary), while Escape continues to Step 2', async () => {
    const dataDir = makeTmpDir('gv-r14-setup-data-');
    const wsDir = makeTmpDir('gv-r14-setup-ws-');
    const daemon = startR14UiDaemon(dataDir, wsDir);

    try {
      await withSimulatedTty(async () => {
        // (A) SIGINT during Step 1 of non-accessible `goodvibes setup`
        const sigintBefore = process.listenerCount('SIGINT');
        const sigtermBefore = process.listenerCount('SIGTERM');
        let outSigint = '';
        let emittedSigint = false;
        const codeSigint = await runCli({
          argv: ['setup'],
          cwd: wsDir,
          isTty: true,
          stdout: (s) => {
            outSigint += s;
            if (!emittedSigint && outSigint.includes('GoodVibes Quick Setup (1/2)')) {
              emittedSigint = true;
              queueMicrotask(() => { process.emit('SIGINT', 'SIGINT'); });
            }
          },
          stderr: () => {},
          standaloneDaemonOptions: { dataDir },
        });
        expect(codeSigint).toBe(130);
        expect(outSigint).toContain('GoodVibes Quick Setup (1/2)');
        expect(outSigint).not.toContain('GoodVibes Quick Setup (2/2)');
        expect(outSigint).not.toContain('GoodVibes v4 Setup Check:');
        expect(process.listenerCount('SIGINT')).toBe(sigintBefore);
        expect(process.listenerCount('SIGTERM')).toBe(sigtermBefore);

        // (B) SIGTERM during Step 1 of non-accessible `goodvibes setup`
        let outSigterm = '';
        let emittedSigterm = false;
        const codeSigterm = await runCli({
          argv: ['setup'],
          cwd: wsDir,
          isTty: true,
          stdout: (s) => {
            outSigterm += s;
            if (!emittedSigterm && outSigterm.includes('GoodVibes Quick Setup (1/2)')) {
              emittedSigterm = true;
              queueMicrotask(() => { process.emit('SIGTERM', 'SIGTERM'); });
            }
          },
          stderr: () => {},
          standaloneDaemonOptions: { dataDir },
        });
        expect(codeSigterm).toBe(130);
        expect(outSigterm).toContain('GoodVibes Quick Setup (1/2)');
        expect(outSigterm).not.toContain('GoodVibes Quick Setup (2/2)');
        expect(outSigterm).not.toContain('GoodVibes v4 Setup Check:');
        expect(process.listenerCount('SIGINT')).toBe(sigintBefore);
        expect(process.listenerCount('SIGTERM')).toBe(sigtermBefore);

        // (C) Ctrl+C keypress during Step 1 of non-accessible `goodvibes setup`
        let outCtrlC = '';
        let emittedCtrlC = false;
        const codeCtrlC = await runCli({
          argv: ['setup'],
          cwd: wsDir,
          isTty: true,
          stdout: (s) => {
            outCtrlC += s;
            if (!emittedCtrlC && outCtrlC.includes('GoodVibes Quick Setup (1/2)')) {
              emittedCtrlC = true;
              queueMicrotask(() => {
                process.stdin.emit('keypress', '\x03', { name: 'c', ctrl: true, meta: false, shift: false });
              });
            }
          },
          stderr: () => {},
          standaloneDaemonOptions: { dataDir },
        });
        expect(codeCtrlC).toBe(130);
        expect(outCtrlC).toContain('GoodVibes Quick Setup (1/2)');
        expect(outCtrlC).not.toContain('GoodVibes Quick Setup (2/2)');
        expect(outCtrlC).not.toContain('GoodVibes v4 Setup Check:');
        expect(process.listenerCount('SIGINT')).toBe(sigintBefore);
        expect(process.listenerCount('SIGTERM')).toBe(sigtermBefore);

        // (D) Escape during Step 1 and Step 2 is a soft cancel (NOT abort) -> runs Step 2, prints summary, exits 0
        let outEsc = '';
        let escStage = 0;
        const codeEsc = await runCli({
          argv: ['setup'],
          cwd: wsDir,
          isTty: true,
          stdout: (s) => {
            outEsc += s;
            if (escStage === 0 && outEsc.includes('GoodVibes Quick Setup (1/2)')) {
              escStage = 1;
              queueMicrotask(() => {
                process.stdin.emit('keypress', '\x1b', { name: 'escape', ctrl: false, meta: false, shift: false });
              });
            } else if (escStage === 1 && outEsc.includes('GoodVibes Quick Setup (2/2)')) {
              escStage = 2;
              queueMicrotask(() => {
                process.stdin.emit('keypress', '\x1b', { name: 'escape', ctrl: false, meta: false, shift: false });
              });
            }
          },
          stderr: () => {},
          standaloneDaemonOptions: { dataDir },
        });
        expect(codeEsc).toBe(0);
        expect(outEsc).toContain('GoodVibes Quick Setup (1/2)');
        expect(outEsc).toContain('GoodVibes Quick Setup (2/2)');
        expect(outEsc).toContain('GoodVibes v4 Setup Check:');
        expect(process.listenerCount('SIGINT')).toBe(sigintBefore);
        expect(process.listenerCount('SIGTERM')).toBe(sigtermBefore);
      });

      // (E) Standalone accessible `runInteractivePicker` triggers `onAbort` on SIGINT
      const accStdin = new PassThrough();
      let accAborted = false;
      const accPromise = runInteractivePicker({
        title: 'Accessible Abort Test',
        items: [{ id: 'a', label: 'Alpha' }],
        out: () => {},
        accessible: true,
        stdin: accStdin,
        onAbort: () => { accAborted = true; },
      });
      process.emit('SIGINT', 'SIGINT');
      expect(await accPromise).toBeNull();
      expect(accAborted).toBe(true);
      accStdin.end();
    } finally {
      daemon.stop();
    }
  });

  test('#3: ps (--wide/--flat/--quiet), sessions, accessible picker, and --inline --no-color emit zero OSC/BiDi/SGR/injected-newline escapes', async () => {
    const dataDir = makeTmpDir('gv-r14-san-data-');
    const wsDir = makeTmpDir('gv-r14-san-ws-');
    const daemon = startR14UiDaemon(dataDir, wsDir);

    try {
      // (A) `ps --wide`, `ps --flat`, `ps --quiet`
      for (const flags of [['ps', '--wide', '--all'], ['ps', '--flat', '--all'], ['ps', '--quiet', '--all']]) {
        let psOut = '';
        const code = await runCli({
          argv: flags,
          cwd: wsDir,
          stdout: (s) => { psOut += s; },
          stderr: () => {},
          standaloneDaemonOptions: { dataDir },
        });
        expect(code, flags.join(' ')).toBe(0);
        expect(psOut, flags.join(' ')).not.toContain('\x1b');
        expect(psOut, flags.join(' ')).not.toContain('\x07');
        expect(psOut, flags.join(' ')).not.toContain('\u202e');
        const lines = psOut.trimEnd().split('\n');
        expect(lines.length, flags.join(' ')).toBe(1);
        expect(lines[0], flags.join(' ')).toContain('node-1 SPOOF_ID');
      }

      // (B) `goodvibes sessions`
      let sessOut = '';
      const sessCode = await runCli({
        argv: ['sessions'],
        cwd: wsDir,
        stdout: (s) => { sessOut += s; },
        stderr: () => {},
        standaloneDaemonOptions: { dataDir },
      });
      expect(sessCode).toBe(0);
      expect(sessOut).not.toContain('\x1b');
      expect(sessOut).not.toContain('\x07');
      expect(sessOut).not.toContain('\u202e');
      const sessLines = sessOut.trimEnd().split('\n');
      expect(sessLines.length).toBe(1);
      expect(sessLines[0]).toContain('RedTitle');

      // (C) Accessible `runInteractivePicker` collapses newlines in title/category/label/detail so menu items cannot be spoofed
      let pickerOut = '';
      const picked = await runInteractivePicker({
        title: 'Pick Item\n  2. SPOOFED TITLE\x1b]0;pwn\x07\u202e',
        items: [
          {
            id: 'one',
            category: 'Cat\x1b[31m\nSPOOF_CAT',
            label: 'Real Label\u202e\n  2. SPOOFED MENU ITEM',
            detail: 'Detail\x1b]52;c;YQ==\x07\n  3. SPOOFED DETAIL',
          },
        ],
        out: (s) => { pickerOut += s; },
        accessible: true,
        readLine: async () => '1',
      });
      expect(picked?.id).toBe('one');
      expect(pickerOut).not.toContain('\x1b');
      expect(pickerOut).not.toContain('\x07');
      expect(pickerOut).not.toContain('\u202e');
      // Only 3 lines: title line, item 1 line, prompt line (zero spoofed item 2/3 lines!)
      const pickerLines = pickerOut.split('\n');
      expect(pickerLines.length).toBe(3);
      expect(pickerLines[1]?.startsWith('  1. ')).toBe(true);
      expect(pickerLines.some((l) => /^\s*2\.\s/.test(l))).toBe(false);

      // (D) `--inline --no-color` emits ZERO SGR/ANSI escapes on stdout and stderr
      const inlineDataDir = makeTmpDir('gv-r14-inline-data-');
      const inlineWsDir = makeTmpDir('gv-r14-inline-ws-');
      const styledDriver: AgentDriver = {
        id: 'native',
        displayName: 'GoodVibes Native (R14 Inline)',
        capabilities: { streaming: true, tools: false, steer: false, rollback: false, usageProbe: false },
        async probeStatus() {
          return {
            id: 'native',
            displayName: 'GoodVibes Native (R14 Inline)',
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
              if (prompt.includes('fail-ansi')) {
                throw new Error('\x1b[31mRedError\x1b[0m \x1b]0;pwn\x07\u202eDetail');
              }
              const reply = '\x1b[31mColored\x1b[0m \x1b]0;pwn\x07\u202eReply';
              cb.onDelta(reply);
              return { content: reply, cancelled: false };
            },
            async interrupt() {},
            async stop() {},
          };
        },
      };
      const inlineStdin = new PassThrough();
      let inlineOut = '';
      let inlineErr = '';
      let inlineStage = 0;
      const inlineCode = await runCli({
        argv: ['--inline', '--no-color', '--standalone'],
        cwd: inlineWsDir,
        isTty: true,
        stdin: inlineStdin,
        stdout: (s) => {
          inlineOut += s;
          if (inlineStage === 0 && inlineOut.includes('GoodVibes')) {
            inlineStage = 1;
            queueMicrotask(() => { inlineStdin.write('hello styled\n'); });
          } else if (inlineStage === 1 && inlineOut.includes('Colored') && inlineOut.includes('Reply')) {
            inlineStage = 2;
            queueMicrotask(() => { inlineStdin.write('fail-ansi\n'); });
          }
        },
        stderr: (s) => {
          inlineErr += s;
          if (inlineStage === 2 && inlineErr.includes('RedError')) {
            inlineStage = 3;
            queueMicrotask(() => { inlineStdin.write('/quit\n'); });
          }
        },
        standaloneDaemonOptions: { dataDir: inlineDataDir, port: 0, customDrivers: [styledDriver] },
      });
      expect(inlineCode).toBe(0);
      expect(inlineStage).toBe(3);
      expect(inlineOut).toContain('Colored Reply');
      expect(inlineOut).not.toMatch(/\x1b\[[0-9;:]*m/);
      expect(inlineOut).not.toContain('\x1b]');
      expect(inlineOut).not.toContain('\x07');
      expect(inlineOut).not.toContain('\u202e');
      expect(inlineErr).toContain('RedError Detail');
      expect(inlineErr).not.toContain('\x1b');
      expect(inlineErr).not.toContain('\x07');
      expect(inlineErr).not.toContain('\u202e');
    } finally {
      daemon.stop();
    }
  });

  test('#4: validateJournalRecord enforces VALID_INTAKE_REASONS and rejects empty/control-char IDs, while intake text output sanitizes BiDi controls', async () => {
    const validBinding: IntakeBinding = {
      endpoint: 'http://127.0.0.1:4878',
      projectId: 'proj-r14',
      workspace: '/tmp/ws-r14',
      principalId: 'owner',
    };
    const baseRaw = {
      binding: validBinding,
      command: { requestId: 'req-r14', inputId: 'inp-r14', text: 'hello' },
      state: 'blocked',
      sessionId: 'sess-r14',
      turnId: 'turn-r14',
      hostedSource: 'cloud-r14',
      execution: { sourceRevision: 1, target: 'turn-r14' },
      updatedAt: '2026-12-13T00:00:00.000Z',
    };

    // (A) All 5 valid reasons and `null` pass
    const validReasons: ReadonlyArray<NativeIntakeReason> = [
      'unsupported-source',
      'missing-context',
      'semantic',
      'exhausted',
      'decision-model',
      null,
    ];
    expect(VALID_INTAKE_REASONS.size).toBe(5);
    for (const reason of validReasons) {
      const rec = validateJournalRecord({ ...baseRaw, reason });
      expect(rec.reason).toBe(reason);
    }

    // (B) Invalid `reason` strings are rejected
    for (const badReason of ['bogus', '', '   ', 'semantic\n', '\x1b[31msemantic\x1b[0m', 'unknown-reason']) {
      expect(() => validateJournalRecord({ ...baseRaw, reason: badReason }), `reason=${JSON.stringify(badReason)}`).toThrow(
        NativeIntakeJournalError,
      );
    }

    // (C) Empty, whitespace-only, and control-char values are rejected for all 6 ID fields
    const badIds = ['', '   ', 'id\x00null', 'id\nnewline', 'id\x1b[31mesc', 'id\x7fdel'];
    for (const bad of badIds) {
      expect(() => validateJournalRecord({ ...baseRaw, sessionId: bad }), `sessionId=${JSON.stringify(bad)}`).toThrow(NativeIntakeJournalError);
      expect(() => validateJournalRecord({ ...baseRaw, turnId: bad }), `turnId=${JSON.stringify(bad)}`).toThrow(NativeIntakeJournalError);
      expect(() => validateJournalRecord({ ...baseRaw, hostedSource: bad }), `hostedSource=${JSON.stringify(bad)}`).toThrow(NativeIntakeJournalError);
      expect(() => validateJournalRecord({ ...baseRaw, command: { ...baseRaw.command, requestId: bad } }), `requestId=${JSON.stringify(bad)}`).toThrow(NativeIntakeJournalError);
      expect(() => validateJournalRecord({ ...baseRaw, command: { ...baseRaw.command, inputId: bad } }), `inputId=${JSON.stringify(bad)}`).toThrow(NativeIntakeJournalError);
      expect(() => validateJournalRecord({ ...baseRaw, execution: { sourceRevision: 1, target: bad } }), `execution.target=${JSON.stringify(bad)}`).toThrow(NativeIntakeJournalError);
    }

    // (D) Defense-in-depth sanitization in `--intake-status`, `--intake-resume`, `--intake-cancel` text output (BiDi override stripped)
    const dataDir = makeTmpDir('gv-r14-intake-out-data-');
    const wsDir = makeTmpDir('gv-r14-intake-out-ws-');
    const journal = new NativeConversationIntakeJournal(join(dataDir, 'headless-intake-journal.json'));
    const principal = process.env['USER']?.trim() || process.env['USERNAME']?.trim() || 'owner';
    const localBinding = validateIntakeBinding({
      endpoint: 'http://127.0.0.1:4878',
      projectId: basename(wsDir) || 'workspace',
      workspace: wsDir,
      principalId: principal,
    });
    journal.save(
      localBinding,
      {
        command: { requestId: 'req-\u202e-spoof', inputId: 'inp-1', text: 'a \u202espoof' },
        state: 'blocked',
        sessionId: 'sess-\u202e-spoof',
        reason: 'semantic',
      },
      null,
    );

    let statusText = '';
    const statusCode = await runCli({
      argv: ['run', '--intake-status', '--standalone'],
      cwd: wsDir,
      stdout: (s) => { statusText += s; },
      stderr: () => {},
      standaloneDaemonOptions: { dataDir },
    });
    expect(statusCode).toBe(1);
    expect(statusText).toContain('Its message: a spoof');
    expect(statusText).not.toContain('\u202e');

    let resumeErr = '';
    const resumeCode = await runCli({
      argv: ['run', '--intake-resume', '--standalone'],
      cwd: wsDir,
      stdout: () => {},
      stderr: (s) => { resumeErr += s; },
      standaloneDaemonOptions: { dataDir },
    });
    expect(resumeCode).toBe(1);
    expect(resumeErr).toContain('was refused (semantic)');
    expect(resumeErr).not.toContain('\u202e');

    let cancelText = '';
    const cancelCode = await runCli({
      argv: ['run', '--intake-cancel', '--standalone'],
      cwd: wsDir,
      stdout: (s) => { cancelText += s; },
      stderr: () => {},
      standaloneDaemonOptions: { dataDir },
    });
    expect(cancelCode).toBe(0);
    expect(cancelText).toContain('is forgotten');
    expect(cancelText).not.toContain('\u202e');
  });

  test('#5: renderSplashAnsi respects TERM=dumb by emitting zero ANSI escapes', () => {
    const dumbLines = renderSplashAnsi(92, {}, { TERM: 'dumb' });
    expect(dumbLines.length).toBeGreaterThan(0);
    const dumbJoined = dumbLines.join('\n');
    expect(dumbJoined).not.toContain('\x1b[');
    expect(dumbJoined).not.toContain('\x1b');

    // Positive control: standard color terminal DOES emit ANSI gradient escapes
    const colorLines = renderSplashAnsi(92, {}, { TERM: 'xterm-256color' });
    expect(colorLines.join('\n')).toContain('\x1b[');
  });
});
