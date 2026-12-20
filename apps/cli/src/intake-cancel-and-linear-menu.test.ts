import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { AgentDriver, DriverSession } from '@goodvibes/driver-core';
import type { ContainedProcessHandle } from '@goodvibes/sandbox';
import { runCli } from './cli.ts';
import {
  NativeConversationIntakeJournal,
  NativeIntakeJournalError,
  validateIntakeBinding,
  type IntakeBinding,
} from './intake-journal.ts';
import { parseSshTarget, SshToolShimClient } from './ssh-remote.ts';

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

function createCountingEchoDriver(): {
  readonly driver: AgentDriver;
  readonly sentPrompts: string[];
} {
  const sentPrompts: string[] = [];
  const driver: AgentDriver = {
    id: 'native',
    displayName: 'GoodVibes Native (R11 Test)',
    capabilities: { streaming: true, tools: true, steer: true, rollback: true, usageProbe: false },
    async probeStatus() {
      return {
        id: 'native',
        displayName: 'GoodVibes Native (R11 Test)',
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
          sentPrompts.push(prompt);
          const reply = `echo:${prompt}`;
          cb.onDelta(reply);
          return { content: reply, cancelled: false };
        },
        async interrupt() {},
        async stop() {},
      };
    },
  };
  return { driver, sentPrompts };
}

type R11DaemonMode =
  | 'queued-delete-false-cancel-false'
  | 'queued-delete-false-cancel-true'
  | 'queued-delete-legacy-ok-cancel-legacy-ok'
  | 'queued-delete-confirmed-true'
  | 'active-turn-cancel-false'
  | 'buffered-queue-dequeued-before-send-resolved';

interface R11DaemonHarness {
  readonly url: string;
  readonly wsUrl: string;
  readonly token: string;
  readonly getQueueDeleteCalls: () => number;
  readonly getTurnCancelCalls: () => number;
  readonly resetCounts: () => void;
  readonly setMode: (next: R11DaemonMode) => void;
  readonly stop: () => void;
}

function startR11CancelDaemon(dataDir: string, initialMode: R11DaemonMode): R11DaemonHarness {
  let mode: R11DaemonMode = initialMode;
  let queueDeleteCalls = 0;
  let turnCancelCalls = 0;
  const token = 'r11-test-local-token';
  const sessionId = 'sess-r11-cancel';
  const now = Date.now();
  const baseSession = {
    id: sessionId,
    projectId: 'proj-r11',
    title: 'R11 Cancel Session',
    driverId: 'native',
    model: 'gpt-5',
    status: 'idle',
    activeTurnId: null,
    createdAt: now,
    updatedAt: now,
  };

  const triggerCliSigint = (): void => {
    const listeners = process.listeners('SIGINT');
    const last = listeners[listeners.length - 1];
    if (typeof last === 'function') {
      (last as () => void)();
    }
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

        if (msg.method === 'shell.snapshot') {
          replyOk({
            cursor: 1,
            permissionMode: 'jev-decides',
            autonomyLevel: 'medium',
            defaultDriver: 'native',
            providerDrivers: {},
            drivers: [],
            projects: [{ id: 'proj-r11', name: 'ws', path: dataDir, createdAt: now, updatedAt: now }],
            sessions: [baseSession],
            approvals: [],
            fleet: [],
            previews: [],
          });
          return;
        }
        if (msg.method === 'project.upsert') {
          replyOk({ id: 'proj-r11', name: 'ws', path: dataDir, createdAt: now, updatedAt: now });
          return;
        }
        if (msg.method === 'session.create') {
          replyOk(baseSession);
          return;
        }
        if (msg.method === 'session.detail') {
          if (mode === 'queued-delete-false-cancel-false' || mode === 'queued-delete-false-cancel-true') {
            const dequeuedTurnId = mode === 'queued-delete-false-cancel-true' ? 'turn-dequeued-c' : 'turn-dequeued-a';
            replyOk({
              cursor: 2,
              session: { ...baseSession, status: 'running', activeTurnId: dequeuedTurnId },
              messages: [
                {
                  id: 'q-item-r11',
                  sessionId,
                  turnId: dequeuedTurnId,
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
          replyOk({ cursor: 2, session: baseSession, messages: [], queued: [], checkpoints: [] });
          return;
        }
        if (msg.method === 'queue.delete') {
          queueDeleteCalls += 1;
          if (mode === 'queued-delete-confirmed-true') {
            replyOk({ ok: true, deleted: true });
          } else if (mode === 'queued-delete-legacy-ok-cancel-legacy-ok') {
            replyOk({ ok: true });
          } else {
            replyOk({ ok: true, deleted: false });
          }
          return;
        }
        if (msg.method === 'turn.cancel') {
          turnCancelCalls += 1;
          if (mode === 'queued-delete-false-cancel-true') {
            replyOk({ ok: true, cancelled: true });
          } else if (mode === 'queued-delete-legacy-ok-cancel-legacy-ok') {
            replyOk({ ok: true });
          } else {
            replyOk({ ok: true, cancelled: false });
          }
          return;
        }
        if (msg.method === 'turn.send') {
          if (mode === 'buffered-queue-dequeued-before-send-resolved') {
            // Emit `queue.dequeued` BEFORE acknowledging `turn.send`, then trigger SIGINT
            // so `bufferedEnvelopes` already holds `queue.dequeued` while `!sendResolved`.
            ws.send(JSON.stringify({
              kind: 'event',
              envelope: {
                seq: 10,
                eventId: 'ev-deq-1',
                ts: Date.now(),
                sessionId,
                event: {
                  type: 'queue.dequeued',
                  sessionId,
                  itemId: 'q-race-1',
                  turnId: 'turn-dequeued-r11',
                },
              },
            }));
            queueMicrotask(() => {
              triggerCliSigint();
              queueMicrotask(() => {
                replyOk({ queued: true, messageId: 'q-race-1' });
              });
            });
            return;
          }
          if (mode === 'active-turn-cancel-false') {
            replyOk({ queued: false, messageId: 'msg-active-1', turnId: 'turn-active-r11' });
            // Wait for CLI timeout to fire `cancelAndFinish` after `sendResolved === true`
            return;
          }
          // All queued modes acknowledge `{ queued: true, messageId }` and wait for CLI timeout
          replyOk({ queued: true, messageId: 'q-item-r11' });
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
    wsUrl,
    token,
    getQueueDeleteCalls: () => queueDeleteCalls,
    getTurnCancelCalls: () => turnCancelCalls,
    resetCounts: () => {
      queueDeleteCalls = 0;
      turnCancelCalls = 0;
    },
    setMode: (next) => { mode = next; },
    stop: () => { server.stop(true); },
  };
}

describe('intake cancel and linear menu', () => {
  test('#1: --intake-cancel never deletes shared journal on lock conflict or CAS mismatch, preserves other workspaces, and resets corrupt JSON only under lock', async () => {
    const dataDir = makeTmpDir('gv-r11-cancel-data-');
    const wsA = makeTmpDir('gv-r11-cancel-wsa-');
    const wsB = makeTmpDir('gv-r11-cancel-wsb-');
    const journalPath = join(dataDir, 'headless-intake-journal.json');
    const lockPath = `${journalPath}.lock`;
    const journal = new NativeConversationIntakeJournal(journalPath);
    const principal = process.env['USER']?.trim() || process.env['USERNAME']?.trim() || 'owner';

    const bindingA: IntakeBinding = validateIntakeBinding({
      endpoint: 'http://127.0.0.1:4878',
      projectId: basename(wsA) || 'workspace',
      workspace: wsA,
      principalId: principal,
    });
    const bindingB: IntakeBinding = validateIntakeBinding({
      endpoint: 'http://127.0.0.1:4878',
      projectId: basename(wsB) || 'workspace',
      workspace: wsB,
      principalId: principal,
    });

    journal.save(bindingA, {
      command: { requestId: 'req-a-1', inputId: 'inp-a-1', text: 'workspace A task' },
      state: 'captured',
    }, null);
    journal.save(bindingB, {
      command: { requestId: 'req-b-1', inputId: 'inp-b-1', text: 'workspace B task' },
      state: 'processing',
      dispatch: { sourceRevision: 1 },
    }, null);

    // (A) Active lock conflict during `--intake-cancel`: MUST fail closed (exit 3 / native-unknown)
    //     and MUST NOT delete `headless-intake-journal.json` or clobber Workspace B!
    writeFileSync(lockPath, String(process.pid), 'utf8');
    let outConflict = '';
    const codeConflict = await runCli({
      argv: ['run', '--intake-cancel', '--output=json'],
      cwd: wsA,
      stdout: (s) => { outConflict += s; },
      stderr: () => {},
      standaloneDaemonOptions: { dataDir },
    });
    expect(codeConflict).toBe(3);
    expect(JSON.parse(outConflict)).toMatchObject({ ok: false, stopReason: 'native-unknown' });
    expect(existsSync(journalPath)).toBe(true);
    rmSync(lockPath, { force: true });

    // Both Workspace A and Workspace B records remain completely intact
    expect(journal.get(bindingA)?.command.requestId).toBe('req-a-1');
    expect(journal.get(bindingB)?.command.requestId).toBe('req-b-1');

    // (B) Direct CAS mismatch on `remove()` throws `NativeIntakeJournalError('mismatch')`
    //     and preserves both records untouched
    let casErr: unknown;
    try {
      journal.remove(bindingA, 'req-a-stale', 'inp-a-stale');
    } catch (err) {
      casErr = err;
    }
    expect(casErr).toBeInstanceOf(NativeIntakeJournalError);
    expect((casErr as NativeIntakeJournalError).code).toBe('mismatch');
    expect(journal.get(bindingA)?.command.requestId).toBe('req-a-1');
    expect(journal.get(bindingB)?.command.requestId).toBe('req-b-1');

    // (C) Normal `--intake-cancel` in Workspace A removes ONLY Workspace A and preserves Workspace B
    let outCancelA = '';
    const codeCancelA = await runCli({
      argv: ['run', '--intake-cancel', '--output=json'],
      cwd: wsA,
      stdout: (s) => { outCancelA += s; },
      stderr: () => {},
      standaloneDaemonOptions: { dataDir },
    });
    expect(codeCancelA).toBe(0);
    expect(JSON.parse(outCancelA)).toMatchObject({ ok: true, stopReason: 'native-cancelled', requestId: 'req-a-1' });
    expect(journal.get(bindingA)).toBeUndefined();
    expect(journal.get(bindingB)?.command.requestId).toBe('req-b-1');

    // (D) Corrupt JSON under active lock MUST fail closed (exit 3) without unlinking;
    //     once lock is released, `--intake-cancel` resets cleanly under lock (exit 0, resetJournal: true).
    writeFileSync(journalPath, '{not valid json', 'utf8');
    writeFileSync(lockPath, String(process.pid), 'utf8');
    let outCorruptLocked = '';
    const codeCorruptLocked = await runCli({
      argv: ['run', '--intake-cancel', '--output=json'],
      cwd: wsA,
      stdout: (s) => { outCorruptLocked += s; },
      stderr: () => {},
      standaloneDaemonOptions: { dataDir },
    });
    expect(codeCorruptLocked).toBe(3);
    expect(JSON.parse(outCorruptLocked)).toMatchObject({ ok: false, stopReason: 'native-unknown' });
    expect(existsSync(journalPath)).toBe(true);
    rmSync(lockPath, { force: true });

    let outCorruptReset = '';
    const codeCorruptReset = await runCli({
      argv: ['run', '--intake-cancel', '--output=json'],
      cwd: wsA,
      stdout: (s) => { outCorruptReset += s; },
      stderr: () => {},
      standaloneDaemonOptions: { dataDir },
    });
    expect(codeCorruptReset).toBe(0);
    expect(JSON.parse(outCorruptReset)).toMatchObject({ ok: true, stopReason: 'native-cancelled', resetJournal: true });
    expect(existsSync(journalPath)).toBe(false);
  });

  test('#2: cancelAndFinish requires explicit deleted:true / cancelled:true confirmation, falls back from queue.delete to turn.cancel, and handles buffered queue.dequeued before sendResolved', async () => {
    const dataDir = makeTmpDir('gv-r11-cancel-rpc-data-');
    const wsDir = makeTmpDir('gv-r11-cancel-rpc-ws-');
    const daemon = startR11CancelDaemon(dataDir, 'queued-delete-false-cancel-false');
    const journal = new NativeConversationIntakeJournal(join(dataDir, 'headless-intake-journal.json'));
    const binding: IntakeBinding = validateIntakeBinding({
      endpoint: daemon.url,
      projectId: basename(wsDir) || 'workspace',
      workspace: wsDir,
      principalId: process.env['USER']?.trim() || process.env['USERNAME']?.trim() || 'owner',
    });

    try {
      // (A) `queue.delete -> { ok: true, deleted: false }` falls back to `turn.cancel -> { ok: true, cancelled: false }`:
      //     cancellation is NOT confirmed -> intake record MUST be preserved for recovery!
      const codeA = await runCli({
        argv: ['run', 'queued unconfirmed prompt', '--timeout', '35ms', '--output=json'],
        cwd: wsDir,
        stdout: () => {},
        stderr: () => {},
        standaloneDaemonOptions: { dataDir },
      });
      expect(codeA).toBe(124);
      expect(daemon.getQueueDeleteCalls()).toBe(1);
      expect(daemon.getTurnCancelCalls()).toBe(1);
      expect(journal.get(binding)).toBeDefined();
      expect(journal.get(binding)!.state).toBe('turn');
      expect(journal.get(binding)!.turnId).toBe('turn-dequeued-a');
      journal.remove(binding, journal.get(binding)!.command.requestId, journal.get(binding)!.command.inputId);

      // (B) Legacy `{ ok: true }` (missing `deleted` boolean -> `'unknown'`) MUST fail closed WITHOUT calling `turn.cancel` and preserve the intake record!
      daemon.resetCounts();
      daemon.setMode('queued-delete-legacy-ok-cancel-legacy-ok');
      const codeB = await runCli({
        argv: ['run', 'legacy ok prompt', '--timeout', '35ms', '--output=json'],
        cwd: wsDir,
        stdout: () => {},
        stderr: () => {},
        standaloneDaemonOptions: { dataDir },
      });
      expect(codeB).toBe(124);
      expect(daemon.getQueueDeleteCalls()).toBe(1);
      expect(daemon.getTurnCancelCalls()).toBe(0);
      expect(journal.get(binding)).toBeDefined();
      journal.remove(binding, journal.get(binding)!.command.requestId, journal.get(binding)!.command.inputId);

      // (C) `queue.delete -> { ok: true, deleted: false }` falls back to `turn.cancel -> { ok: true, cancelled: true }`:
      //     explicitly confirmed cancellation clears the intake record cleanly.
      daemon.resetCounts();
      daemon.setMode('queued-delete-false-cancel-true');
      const codeC = await runCli({
        argv: ['run', 'queued fallback confirmed cancel', '--timeout', '35ms', '--output=json'],
        cwd: wsDir,
        stdout: () => {},
        stderr: () => {},
        standaloneDaemonOptions: { dataDir },
      });
      expect(codeC).toBe(124);
      expect(daemon.getQueueDeleteCalls()).toBe(1);
      expect(daemon.getTurnCancelCalls()).toBe(1);
      expect(journal.get(binding)).toBeUndefined();

      // (D) `queue.delete -> { ok: true, deleted: true }` confirms immediately without calling `turn.cancel`.
      daemon.resetCounts();
      daemon.setMode('queued-delete-confirmed-true');
      const codeD = await runCli({
        argv: ['run', 'queued deleted confirmed', '--timeout', '35ms', '--output=json'],
        cwd: wsDir,
        stdout: () => {},
        stderr: () => {},
        standaloneDaemonOptions: { dataDir },
      });
      expect(codeD).toBe(124);
      expect(daemon.getQueueDeleteCalls()).toBe(1);
      expect(daemon.getTurnCancelCalls()).toBe(0);
      expect(journal.get(binding)).toBeUndefined();

      // (E) Active turn with `turn.cancel -> { ok: true, cancelled: false }` preserves intake record (`state: 'turn'`).
      daemon.resetCounts();
      daemon.setMode('active-turn-cancel-false');
      const codeE = await runCli({
        argv: ['run', 'active turn unconfirmed cancel', '--timeout', '35ms', '--output=json'],
        cwd: wsDir,
        stdout: () => {},
        stderr: () => {},
        standaloneDaemonOptions: { dataDir },
      });
      expect(codeE).toBe(124);
      expect(daemon.getTurnCancelCalls()).toBe(1);
      const recE = journal.get(binding);
      expect(recE).toBeDefined();
      expect(recE!.state).toBe('turn');
      expect(recE!.turnId).toBe('turn-active-r11');
      journal.remove(binding, recE!.command.requestId, recE!.command.inputId);

      // (F) Buffered `queue.dequeued` arrives BEFORE `sendResolved`: `cancelAndFinish` skips `queue.delete`,
      //     promotes intake record to `state: 'turn'` with `turnId`, calls `turn.cancel`, and preserves record when `cancelled: false`.
      daemon.resetCounts();
      daemon.setMode('buffered-queue-dequeued-before-send-resolved');
      const codeF = await runCli({
        argv: ['run', 'buffered queue dequeued race', '--output=json'],
        cwd: wsDir,
        stdout: () => {},
        stderr: () => {},
        standaloneDaemonOptions: { dataDir },
      });
      expect(codeF).toBe(130);
      expect(daemon.getQueueDeleteCalls()).toBe(0);
      expect(daemon.getTurnCancelCalls()).toBe(1);
      const recF = journal.get(binding);
      expect(recF).toBeDefined();
      expect(recF!.state).toBe('turn');
      expect(recF!.turnId).toBe('turn-dequeued-r11');
      expect(recF!.execution).toEqual({ sourceRevision: 1, target: 'turn-dequeued-r11' });
      journal.remove(binding, recF!.command.requestId, recF!.command.inputId);
    } finally {
      daemon.stop();
    }
  });

  test('#3: --accessible /menu parameterized command prompts linearly instead of calling rl.write so blank cancel + /quit exits cleanly', async () => {
    const dataDir = makeTmpDir('gv-r11-acc-param-data-');
    const wsDir = makeTmpDir('gv-r11-acc-param-ws-');
    const { driver, sentPrompts } = createCountingEchoDriver();
    const stdin = new PassThrough();
    let stdoutBuf = '';
    let stage = 0;

    const onStdout = (chunk: string): void => {
      stdoutBuf += chunk;
      if (stage === 0 && stdoutBuf.includes('gv> ')) {
        stage = 1;
        queueMicrotask(() => { stdin.write('/menu\n'); });
      } else if (stage === 1 && stdoutBuf.includes('Enter number or filter text (blank to cancel): ')) {
        stage = 2;
        // Filter specifically to the parameterized `/effort` slash command
        queueMicrotask(() => { stdin.write('/effort\n'); });
      } else if (stage === 2 && stdoutBuf.includes('Arguments for /effort (blank to cancel): ')) {
        stage = 3;
        // Blank line cancels cleanly without polluting readline's buffer
        queueMicrotask(() => { stdin.write('\n'); });
      } else if (stage === 3 && stdoutBuf.includes('Cancelled.\n') && stdoutBuf.split('gv> ').length >= 3) {
        stage = 4;
        // Re-open `/menu`, pick `/effort`, and provide a real argument linearly
        queueMicrotask(() => { stdin.write('/menu\n'); });
      } else if (stage === 4 && stdoutBuf.split('Enter number or filter text (blank to cancel): ').length >= 3) {
        stage = 5;
        queueMicrotask(() => { stdin.write('/effort\n'); });
      } else if (stage === 5 && stdoutBuf.split('Arguments for /effort (blank to cancel): ').length >= 3) {
        stage = 6;
        queueMicrotask(() => { stdin.write('high\n'); });
      } else if (stage === 6 && stdoutBuf.includes('high') && stdoutBuf.split('gv> ').length >= 4) {
        stage = 7;
        // `/quit` must execute cleanly as `/quit` (NOT `/effort /quit`!)
        queueMicrotask(() => { stdin.write('/quit\n'); });
      }
    };

    const code = await runCli({
      argv: ['--accessible', '--standalone'],
      cwd: wsDir,
      isTty: true,
      stdin,
      stdout: onStdout,
      stderr: () => {},
      standaloneDaemonOptions: { dataDir, port: 0, customDrivers: [driver] },
    });

    expect(code).toBe(0);
    expect(stage).toBe(7);
    expect(stdoutBuf).toContain('Arguments for /effort (blank to cancel): ');
    expect(stdoutBuf).toContain('Cancelled.');
    expect(stdoutBuf).toContain('high');
    expect(stdoutBuf).not.toContain('\x1b[');
    expect(sentPrompts).toEqual([]);
  });

  test('#4: malformed --host and invalid daemon.json URL fail cleanly with exit code 2 (zero unhandled rejections), and bare IPv6 --host ::1 is bracketed', async () => {
    const dataDir = makeTmpDir('gv-r11-host-data-');
    const wsDir = makeTmpDir('gv-r11-host-ws-');

    // (A) Malformed `--host bad:host` rejected cleanly at arg validation with exit code 2
    for (const flag of ['--intake-status', '--intake-cancel', '--intake-retry', '--intake-resume']) {
      let out = '';
      const code = await runCli({
        argv: ['run', flag, '--host', 'bad:host', '--output=json'],
        cwd: wsDir,
        stdout: (s) => { out += s; },
        stderr: () => {},
        standaloneDaemonOptions: { dataDir },
      });
      expect(code, flag).toBe(2);
      expect(JSON.parse(out), flag).toMatchObject({ ok: false, stopReason: 'usage_error' });
    }

    // (B) Valid bare IPv6 `--host ::1` produces `http://[::1]:4878` and resolves intake records cleanly
    const journal = new NativeConversationIntakeJournal(join(dataDir, 'headless-intake-journal.json'));
    const principal = process.env['USER']?.trim() || process.env['USERNAME']?.trim() || 'owner';
    const ipv6Binding = validateIntakeBinding({
      endpoint: 'http://[::1]:4878',
      projectId: basename(wsDir) || 'workspace',
      workspace: wsDir,
      principalId: principal,
    });
    journal.save(ipv6Binding, {
      command: { requestId: 'req-ipv6-1', inputId: 'inp-ipv6-1', text: 'ipv6 task' },
      state: 'captured',
    }, null);

    let ipv6Out = '';
    const ipv6Code = await runCli({
      argv: ['run', '--intake-status', '--host', '::1', '--output=json'],
      cwd: wsDir,
      stdout: (s) => { ipv6Out += s; },
      stderr: () => {},
      standaloneDaemonOptions: { dataDir },
    });
    expect(ipv6Code).toBe(0);
    expect(JSON.parse(ipv6Out)).toMatchObject({
      ok: true,
      intake: { status: 'pending', nextStep: 'retry' },
    });

    // (C) Tampered `daemon.json` URL (contains query params) is rejected by `readLiveDiscovery()`
    //     without even probing the health server or leaking the token, and falls back cleanly without unhandled rejections!
    const badDiscDir = makeTmpDir('gv-r11-baddisc-data-');
    let healthHits = 0;
    const healthServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch() {
        healthHits += 1;
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });
    try {
      writeFileSync(
        join(badDiscDir, 'daemon.json'),
        JSON.stringify({
          pid: process.pid,
          url: `http://127.0.0.1:${healthServer.port}/?disallowed=query`,
          wsUrl: `ws://127.0.0.1:${healthServer.port}/ws`,
          token: 'r11-bad-disc-token',
        }),
        'utf8',
      );
      for (const flag of ['--intake-status', '--intake-cancel', '--intake-resume']) {
        let out = '';
        const code = await runCli({
          argv: ['run', flag, '--output=json'],
          cwd: wsDir,
          stdout: (s) => { out += s; },
          stderr: () => {},
          standaloneDaemonOptions: { dataDir: badDiscDir },
        });
        expect(healthHits, flag).toBe(0);
        const parsed = JSON.parse(out) as { ok?: boolean; stopReason?: string };
        if (flag === '--intake-status') {
          expect(code, flag).toBe(0);
          expect(parsed.ok, flag).toBe(true);
        } else {
          // No pending intake record exists in badDiscDir; fails cleanly with usage_error without probing bad daemon.json
          expect(code, flag).toBe(2);
          expect(parsed.stopReason, flag).toBe('usage_error');
        }
      }
    } finally {
      healthServer.stop(true);
    }
  });

  test('#5: SIGINT during an active --accessible modal picker cancels cleanly ([Cancelled]) without wedging the session', async () => {
    const dataDir = makeTmpDir('gv-r11-sigint-acc-data-');
    const wsDir = makeTmpDir('gv-r11-sigint-acc-ws-');
    const { driver, sentPrompts } = createCountingEchoDriver();
    const stdin = new PassThrough();
    let stdoutBuf = '';
    let stage = 0;

    const triggerCliSigint = (): void => {
      const listeners = process.listeners('SIGINT');
      const last = listeners[listeners.length - 1];
      if (typeof last === 'function') {
        (last as () => void)();
      }
    };

    const onStdout = (chunk: string): void => {
      stdoutBuf += chunk;
      if (stage === 0 && stdoutBuf.includes('gv> ')) {
        stage = 1;
        queueMicrotask(() => { stdin.write('/menu\n'); });
      } else if (stage === 1 && stdoutBuf.includes('Enter number or filter text (blank to cancel): ')) {
        stage = 2;
        // Fire SIGINT while `--accessible` modal picker is waiting on `pendingAccessibleLineResolver`
        queueMicrotask(() => { triggerCliSigint(); });
      } else if (stage === 2 && stdoutBuf.includes('[Cancelled]') && stdoutBuf.split('gv> ').length >= 3) {
        stage = 3;
        // Verify outer session is NOT wedged: send a real prompt
        queueMicrotask(() => { stdin.write('still alive after sigint\n'); });
      } else if (stage === 3 && stdoutBuf.includes('echo:still alive after sigint')) {
        stage = 4;
        queueMicrotask(() => { stdin.write('/quit\n'); });
      }
    };

    const code = await runCli({
      argv: ['--accessible', '--standalone'],
      cwd: wsDir,
      isTty: true,
      stdin,
      stdout: onStdout,
      stderr: () => {},
      standaloneDaemonOptions: { dataDir, port: 0, customDrivers: [driver] },
    });

    expect(code).toBe(0);
    expect(stage).toBe(4);
    expect(stdoutBuf).toContain('[Cancelled]');
    expect(stdoutBuf).toContain('echo:still alive after sigint');
    expect(sentPrompts).toEqual(['still alive after sigint']);
  });

  test('#6: SshToolShimClient.callRaw cleans up pending map entry, timer, and AbortSignal listener when stdin.write throws synchronously', async () => {
    const encoder = new TextEncoder();
    let stdoutController: ReadableStreamDefaultController<Uint8Array> | null = null;
    const stdoutStream = new ReadableStream<Uint8Array>({
      start(controller) {
        stdoutController = controller;
      },
    });
    const stderrStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.close();
      },
    });

    let writeCalls = 0;
    const fakeProc: ContainedProcessHandle = {
      pid: 99999,
      sandboxBackend: 'none',
      containmentStatus: 'unavailable',
      sandboxedWithBwrap: false,
      wrappedCmd: ['ssh'],
      stdin: {
        write(data: string | Uint8Array): number {
          writeCalls += 1;
          const text = typeof data === 'string' ? data : new TextDecoder().decode(data);
          if (writeCalls === 1) {
            // Answer initial `ping` from `start()`
            const req = JSON.parse(text.trim()) as { id: number };
            stdoutController?.enqueue(encoder.encode(`${JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { ok: true, cwd: '/tmp' } })}\n`));
            return text.length;
          }
          // Throw synchronously on the `invokeTool` write
          throw new Error('EPIPE simulated sync write failure');
        },
        end(): void {},
        flush(): void {},
      } as unknown as ContainedProcessHandle['stdin'],
      stdout: stdoutStream,
      stderr: stderrStream,
      exited: new Promise<number>(() => {}),
      kill(): void {
        try { stdoutController?.close(); } catch { /* ignore */ }
      },
    };

    const sshClient = new SshToolShimClient(
      parseSshTarget('alice@example.com:/workspace'),
      async () => ({ allowed: true }),
      {
        spawnImpl: () => fakeProc,
        defaultCallTimeoutMs: 60_000,
      },
    );

    await sshClient.start();

    const ac = new AbortController();
    let addedListeners = 0;
    let removedListeners = 0;
    const origAdd = ac.signal.addEventListener.bind(ac.signal);
    const origRemove = ac.signal.removeEventListener.bind(ac.signal);
    ac.signal.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject, opts?: boolean | AddEventListenerOptions) => {
      if (type === 'abort') addedListeners += 1;
      return origAdd(type, listener, opts);
    }) as typeof ac.signal.addEventListener;
    ac.signal.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject, opts?: boolean | EventListenerOptions) => {
      if (type === 'abort') removedListeners += 1;
      return origRemove(type, listener, opts);
    }) as typeof ac.signal.removeEventListener;

    let caughtErr: unknown;
    try {
      await sshClient.invokeTool('read', { path: 'README.md' }, ac.signal);
    } catch (err) {
      caughtErr = err;
    }

    expect(caughtErr).toBeInstanceOf(Error);
    expect((caughtErr as Error).message).toContain('EPIPE simulated sync write failure');

    // Verify `pending` map entry was deleted and `abort` listener was cleaned up
    const pendingMap = (sshClient as unknown as { pending: Map<number, unknown> }).pending;
    expect(pendingMap.size).toBe(0);
    expect(addedListeners).toBe(1);
    expect(removedListeners).toBe(1);

    // Aborting afterwards must NOT invoke `sendCancelBestEffort` / `stdin.write` again
    const writesBeforeAbort = writeCalls;
    ac.abort();
    expect(writeCalls).toBe(writesBeforeAbort);

    await sshClient.close();
  });
});
