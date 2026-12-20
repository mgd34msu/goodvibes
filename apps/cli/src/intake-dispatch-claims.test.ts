import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { AgentDriver, DriverSession } from '@goodvibes/driver-core';
import { runCli } from './cli.ts';
import {
  NativeConversationIntakeJournal,
  validateIntakeBinding,
  validateJournalRecord,
  type IntakeBinding,
} from './intake-journal.ts';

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

function createCountingEchoDriver(onSend?: (prompt: string) => void): {
  readonly driver: AgentDriver;
  readonly sentPrompts: string[];
} {
  const sentPrompts: string[] = [];
  const driver: AgentDriver = {
    id: 'native',
    displayName: 'GoodVibes Native (R10 Test)',
    capabilities: { streaming: true, tools: true, steer: true, rollback: true, usageProbe: false },
    async probeStatus() {
      return {
        id: 'native',
        displayName: 'GoodVibes Native (R10 Test)',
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
          onSend?.(prompt);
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

type FakeDaemonMode =
  | 'hang-send'
  | 'disconnect-on-send'
  | 'late-ack-unconfirmed-cancel'
  | 'refuse-send-rpc'
  | 'complete-send';

interface FakeDaemonHarness {
  readonly url: string;
  readonly wsUrl: string;
  readonly token: string;
  readonly getTurnSendCount: () => number;
  readonly setMode: (next: FakeDaemonMode) => void;
  readonly stop: () => void;
}

function startFakeLoopbackDaemon(dataDir: string, initialMode: FakeDaemonMode): FakeDaemonHarness {
  let mode: FakeDaemonMode = initialMode;
  let turnSendCount = 0;
  let completedReply: { userText: string; assistantText: string } | null = null;
  const token = 'r10-test-local-token';
  const sessionId = 'sess-r10-intake';
  const now = Date.now();
  const baseSession = {
    id: sessionId,
    projectId: 'proj-r10',
    title: 'R10 Intake Session',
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
        const replyErr = (code: string, message: string): void => {
          ws.send(JSON.stringify({ kind: 'rpc.response', requestId: msg.requestId, ok: false, error: { code, message } }));
        };

        if (msg.method === 'shell.snapshot') {
          replyOk({
            cursor: 1,
            permissionMode: 'jev-decides',
            autonomyLevel: 'medium',
            defaultDriver: 'native',
            providerDrivers: {},
            drivers: [],
            projects: [{ id: 'proj-r10', name: 'ws', path: dataDir, createdAt: now, updatedAt: now }],
            sessions: [baseSession],
            approvals: [],
            fleet: [],
            previews: [],
          });
          return;
        }
        if (msg.method === 'project.upsert') {
          replyOk({ id: 'proj-r10', name: 'ws', path: dataDir, createdAt: now, updatedAt: now });
          return;
        }
        if (msg.method === 'session.create') {
          replyOk(baseSession);
          return;
        }
        if (msg.method === 'session.detail') {
          const messages = completedReply
            ? [
                { id: 'm-user', sessionId, role: 'user', content: completedReply.userText, createdAt: now },
                { id: 'm-asst', sessionId, role: 'assistant', content: completedReply.assistantText, createdAt: now + 1 },
              ]
            : [];
          replyOk({ cursor: 2, session: baseSession, messages, queued: [], checkpoints: [] });
          return;
        }
        if (msg.method === 'turn.cancel') {
          replyErr('CANCEL_FAILED', 'Cancel not confirmed in R10 test daemon');
          return;
        }
        if (msg.method === 'turn.send') {
          turnSendCount += 1;
          const promptText = typeof msg.params?.['content'] === 'string' ? msg.params['content'] : '';
          if (mode === 'hang-send') {
            // Intentionally hold `turn.send` open without responding until client timeout expires
            return;
          }
          if (mode === 'disconnect-on-send') {
            ws.close(1011, 'Simulated disconnect while turn.send is in flight');
            return;
          }
          if (mode === 'late-ack-unconfirmed-cancel') {
            // Trigger the CLI's registered SIGINT cancellation handler BEFORE acknowledging `turn.send`
            // so `performCancel()` races `sendPromise`, receives `ack.turnId`, sees `turn.cancel` fail,
            // and promotes the persisted journal record from `processing` -> `turn` with `turnId` & `sessionId`.
            const sigintListeners = process.listeners('SIGINT');
            const cliSigint = sigintListeners[sigintListeners.length - 1];
            if (typeof cliSigint === 'function') {
              (cliSigint as () => void)();
            }
            queueMicrotask(() => {
              replyOk({ queued: false, messageId: 'msg-late-1', turnId: 'turn-late-1' });
            });
            return;
          }
          if (mode === 'refuse-send-rpc') {
            replyErr('INVALID_REQUEST', 'Confirmed pre-start daemon refusal');
            return;
          }
          if (mode === 'complete-send') {
            const turnId = `turn-ok-${turnSendCount}`;
            const assistantText = `recovered:${promptText}`;
            completedReply = { userText: promptText, assistantText };
            replyOk({ queued: false, messageId: `msg-ok-${turnSendCount}`, turnId });
            queueMicrotask(() => {
              ws.send(JSON.stringify({
                kind: 'event',
                envelope: {
                  seq: 10 + turnSendCount * 2,
                  eventId: `ev-start-${turnSendCount}`,
                  ts: Date.now(),
                  sessionId,
                  event: {
                    type: 'turn.started',
                    sessionId,
                    turnId,
                    assistantMessageId: `asst-${turnSendCount}`,
                  },
                },
              }));
              ws.send(JSON.stringify({
                kind: 'event',
                envelope: {
                  seq: 11 + turnSendCount * 2,
                  eventId: `ev-done-${turnSendCount}`,
                  ts: Date.now(),
                  sessionId,
                  event: {
                    type: 'turn.completed',
                    sessionId,
                    turnId,
                    assistantMessageId: `asst-${turnSendCount}`,
                    content: assistantText,
                  },
                },
              }));
            });
            return;
          }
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
    getTurnSendCount: () => turnSendCount,
    setMode: (next) => { mode = next; },
    stop: () => { server.stop(true); },
  };
}

describe('intake dispatch claims', () => {
  test('#1: pre-dispatch intake claim transitions to processing before turn.send; timeout/disconnect stay processing (notSent: false, retry refused), late-ack unconfirmed cancel promotes to turn, and confirmed pre-start RPC refusal downgrades back to captured', async () => {
    const dataDir = makeTmpDir('gv-r10-intake-data-');
    const wsDir = makeTmpDir('gv-r10-intake-ws-');
    const daemon = startFakeLoopbackDaemon(dataDir, 'hang-send');
    const journal = new NativeConversationIntakeJournal(join(dataDir, 'headless-intake-journal.json'));
    const binding: IntakeBinding = validateIntakeBinding({
      endpoint: daemon.url,
      projectId: basename(wsDir) || 'workspace',
      workspace: wsDir,
      principalId: process.env['USER']?.trim() || process.env['USERNAME']?.trim() || 'owner',
    });

    try {
      // (A) Timeout while `turn.send` is in flight -> stays `processing` (NOT `captured`), `notSent: false`, `--intake-retry` refused!
      let outA = '';
      const codeA = await runCli({
        argv: ['run', 'in-flight timeout prompt', '--timeout', '40ms', '--output=json'],
        cwd: wsDir,
        stdout: (s) => { outA += s; },
        stderr: () => {},
        standaloneDaemonOptions: { dataDir },
      });
      expect(codeA).toBe(124);
      expect(JSON.parse(outA)['stopReason']).toBe('timeout');
      expect(daemon.getTurnSendCount()).toBe(1);

      const recA = journal.get(binding);
      expect(recA).toBeDefined();
      expect(() => validateJournalRecord(recA)).not.toThrow();
      expect(recA!.state).toBe('processing');
      expect(recA!.stage).toBe('deciding');
      expect(recA!.dispatch).toEqual({ sourceRevision: 1 });

      let statusOutA = '';
      const statusCodeA = await runCli({
        argv: ['run', '--intake-status', '--output=json'],
        cwd: wsDir,
        stdout: (s) => { statusOutA += s; },
        stderr: () => {},
        standaloneDaemonOptions: { dataDir },
      });
      expect(statusCodeA).toBe(0);
      const statusA = JSON.parse(statusOutA) as {
        intake: { status: string; nextStep: string; notSent?: boolean };
      };
      expect(statusA.intake.status).toBe('unknown');
      expect(statusA.intake.nextStep).toBe('resume');
      expect(statusA.intake.notSent).toBe(false);

      // `--intake-retry` MUST refuse an in-flight `processing` record (exit 2) without re-dispatching
      const retryRefusedA = await runCli({
        argv: ['run', '--intake-retry', '--output=json'],
        cwd: wsDir,
        stdout: () => {},
        stderr: () => {},
        standaloneDaemonOptions: { dataDir },
      });
      expect(retryRefusedA).toBe(2);
      expect(daemon.getTurnSendCount()).toBe(1);

      // `--intake-resume` refuses duplicate side effects when session has no recorded reply (exit 3)
      const resumeRefusedA = await runCli({
        argv: ['run', '--intake-resume', '--output=json'],
        cwd: wsDir,
        stdout: () => {},
        stderr: () => {},
        standaloneDaemonOptions: { dataDir },
      });
      expect(resumeRefusedA).toBe(3);
      expect(daemon.getTurnSendCount()).toBe(1);

      // `--intake-cancel` clears the `processing` record cleanly
      const cancelCodeA = await runCli({
        argv: ['run', '--intake-cancel', '--output=json'],
        cwd: wsDir,
        stdout: () => {},
        stderr: () => {},
        standaloneDaemonOptions: { dataDir },
      });
      expect(cancelCodeA).toBe(0);
      expect(journal.get(binding)).toBeUndefined();

      // (B) WebSocket disconnect while `turn.send` is in flight -> stays `processing`, `notSent: false`, retry refused
      daemon.setMode('disconnect-on-send');
      let outB = '';
      const codeB = await runCli({
        argv: ['run', 'in-flight disconnect prompt', '--output=json'],
        cwd: wsDir,
        stdout: (s) => { outB += s; },
        stderr: () => {},
        standaloneDaemonOptions: { dataDir },
      });
      expect(codeB).toBe(3);
      expect(JSON.parse(outB)['stopReason']).toBe('disconnected');
      expect(daemon.getTurnSendCount()).toBe(2);

      const recB = journal.get(binding);
      expect(recB).toBeDefined();
      expect(recB!.state).toBe('processing');
      expect(recB!.dispatch).toEqual({ sourceRevision: 1 });
      const inspectB = journal.inspectStatus(binding);
      expect(inspectB.status).toBe('unknown');
      expect(inspectB.nextStep).toBe('resume');
      expect(inspectB.notSent).toBe(false);

      const retryRefusedB = await runCli({
        argv: ['run', '--intake-retry', '--output=json'],
        cwd: wsDir,
        stdout: () => {},
        stderr: () => {},
        standaloneDaemonOptions: { dataDir },
      });
      expect(retryRefusedB).toBe(2);
      expect(daemon.getTurnSendCount()).toBe(2);

      expect(
        await runCli({
          argv: ['run', '--intake-cancel', '--output=json'],
          cwd: wsDir,
          stdout: () => {},
          stderr: () => {},
          standaloneDaemonOptions: { dataDir },
        }),
      ).toBe(0);

      // (C) Signal during in-flight `turn.send` followed by late `ack.turnId` and unconfirmed `turn.cancel` -> promotes to `state: 'turn'` with `turnId`, clearing `dispatch`
      daemon.setMode('late-ack-unconfirmed-cancel');
      let outC = '';
      const codeC = await runCli({
        argv: ['run', 'late ack unconfirmed cancel prompt', '--output=json'],
        cwd: wsDir,
        stdout: (s) => { outC += s; },
        stderr: () => {},
        standaloneDaemonOptions: { dataDir },
      });
      expect(codeC).toBe(130);
      expect(JSON.parse(outC)['stopReason']).toBe('cancelled');
      const recC = journal.get(binding);
      expect(recC).toBeDefined();
      expect(() => validateJournalRecord(recC)).not.toThrow();
      expect(recC!.state).toBe('turn');
      expect(recC!.turnId).toBe('turn-late-1');
      expect(recC!.sessionId).toBe('sess-r10-intake');
      expect(recC!.dispatch).toBeUndefined();
      expect(recC!.execution).toEqual({ sourceRevision: 1, target: 'turn-late-1' });
      expect(journal.inspectStatus(binding)).toMatchObject({
        status: 'unknown',
        nextStep: 'resume',
        notSent: false,
      });

      expect(
        await runCli({
          argv: ['run', '--intake-cancel', '--output=json'],
          cwd: wsDir,
          stdout: () => {},
          stderr: () => {},
          standaloneDaemonOptions: { dataDir },
        }),
      ).toBe(0);

      // (D) Confirmed pre-start RPC error response while connected -> downgrades back to `captured`, allowing `--intake-retry`
      daemon.setMode('refuse-send-rpc');
      let outD = '';
      const codeD = await runCli({
        argv: ['run', 'retryable pre-start refusal prompt', '--output=json'],
        cwd: wsDir,
        stdout: (s) => { outD += s; },
        stderr: () => {},
        standaloneDaemonOptions: { dataDir },
      });
      expect(codeD).toBe(1);
      expect(JSON.parse(outD)['error']).toContain('Confirmed pre-start daemon refusal');

      const recD = journal.get(binding);
      expect(recD).toBeDefined();
      expect(recD!.state).toBe('captured');
      expect(recD!.dispatch).toBeUndefined();
      expect(journal.inspectStatus(binding)).toMatchObject({
        status: 'pending',
        nextStep: 'retry',
        notSent: true,
      });

      // `--intake-retry` now succeeds once the daemon accepts the turn
      daemon.setMode('complete-send');
      let retryOutD = '';
      const retryCodeD = await runCli({
        argv: ['run', '--intake-retry', '--output=json'],
        cwd: wsDir,
        stdout: (s) => { retryOutD += s; },
        stderr: () => {},
        standaloneDaemonOptions: { dataDir },
      });
      expect(retryCodeD).toBe(0);
      expect(JSON.parse(retryOutD)).toMatchObject({
        ok: true,
        stopReason: 'completed',
        content: 'recovered:retryable pre-start refusal prompt',
      });
      expect(journal.get(binding)).toBeUndefined();
    } finally {
      daemon.stop();
    }
  });

  test('#2: plain `goodvibes run` fails closed (exit 3 / native-unknown, zero turn.send) on corrupt JSON, invalid record schema, invalid journal version, or directory at intake journal path', async () => {
    const cases: ReadonlyArray<{ readonly label: string; readonly setup: (journalPath: string) => void }> = [
      {
        label: 'corrupt JSON',
        setup: (p) => { writeFileSync(p, '{not valid json', 'utf8'); },
      },
      {
        label: 'invalid record schema',
        setup: (p) => {
          writeFileSync(
            p,
            JSON.stringify({ version: 1, records: [{ binding: null, command: { requestId: '', inputId: '', text: 123 }, state: 'bogus' }] }),
            'utf8',
          );
        },
      },
      {
        label: 'corrupt dispatch fence with execution',
        setup: (p) => {
          writeFileSync(
            p,
            JSON.stringify({
              version: 1,
              records: [
                {
                  binding: { endpoint: 'http://127.0.0.1:4878', projectId: 'ws', workspace: '/tmp/ws', principalId: 'owner' },
                  command: { requestId: 'req-bad', inputId: 'inp-bad', text: 'hello' },
                  state: 'processing',
                  dispatch: { sourceRevision: 1 },
                  execution: { sourceRevision: 1, target: 'turn-1' },
                  updatedAt: new Date().toISOString(),
                },
              ],
            }),
            'utf8',
          );
        },
      },
      {
        label: 'directory at intake journal path',
        setup: (p) => { mkdirSync(p, { recursive: true }); },
      },
    ];

    for (const tc of cases) {
      const dataDir = makeTmpDir('gv-r10-corrupt-data-');
      const wsDir = makeTmpDir('gv-r10-corrupt-ws-');
      const journalPath = join(dataDir, 'headless-intake-journal.json');
      tc.setup(journalPath);

      const { driver, sentPrompts } = createCountingEchoDriver();
      let stdoutBuf = '';
      let stderrBuf = '';
      const code = await runCli({
        argv: ['run', 'must never be dispatched', '--standalone', '--output=json'],
        cwd: wsDir,
        stdout: (s) => { stdoutBuf += s; },
        stderr: (s) => { stderrBuf += s; },
        standaloneDaemonOptions: { dataDir, port: 0, customDrivers: [driver] },
      });

      expect(code, tc.label).toBe(3);
      const parsed = JSON.parse(stdoutBuf) as { ok?: boolean; stopReason?: string; error?: string };
      expect(parsed.ok, tc.label).toBe(false);
      expect(parsed.stopReason, tc.label).toBe('native-unknown');
      expect(parsed.error, tc.label).toBeTruthy();
      expect(stderrBuf, tc.label).toBe('');
      expect(sentPrompts, tc.label).toEqual([]);
    }
  });

  test('#3: `--accessible` inline modal picker consumes selection lines exclusively without leaking to outer readline / turn.send, handles EOF cleanly, and runs openInlineWorkspaceSummary("model") paused via invokePicker', async () => {
    // (A) Live `--accessible` inline session using the REAL `runInteractivePicker` (NO `pickerImpl` override):
    //     `/menu` -> `"1"` (Model Workspace -> `openInlineWorkspaceSummary('model')`) -> `"1"` (first model) -> real prompt -> `/menu` + EOF
    {
      const dataDir = makeTmpDir('gv-r10-acc-data-');
      const wsDir = makeTmpDir('gv-r10-acc-ws-');
      const { driver, sentPrompts } = createCountingEchoDriver();
      const stdin = new PassThrough();
      let stdoutBuf = '';
      let stage = 0;

      const onStdout = (chunk: string): void => {
        stdoutBuf += chunk;
        if (stage === 0 && stdoutBuf.includes('gv> ')) {
          stage = 1;
          queueMicrotask(() => { stdin.write('/menu\n'); });
        } else if (stage === 1 && stdoutBuf.includes('GoodVibes Command Palette & Modals') && stdoutBuf.includes('Enter number or filter text (blank to cancel): ')) {
          stage = 2;
          // Schedule via microtask so `readAccessibleLine()` has already installed `pendingAccessibleLineResolver`
          // Select item 1 (`Model Workspace`) -> calls `openInlineWorkspaceSummary('model')`
          queueMicrotask(() => { stdin.write('1\n'); });
        } else if (stage === 2 && stdoutBuf.includes('Model Workspace\n') && stdoutBuf.split('Enter number or filter text (blank to cancel): ').length >= 3) {
          stage = 3;
          // Select item 1 in Model Workspace while picker is actively waiting on `pendingAccessibleLineResolver`
          queueMicrotask(() => { stdin.write('1\n'); });
        } else if (stage === 3 && stdoutBuf.includes('Session model set to "')) {
          stage = 4;
          // Send a real prompt afterwards to prove outer `rl` still works and only this prompt hits `turn.send`
          queueMicrotask(() => { stdin.write('after-picker prompt\n'); });
        } else if (stage === 4 && stdoutBuf.includes('echo:after-picker prompt')) {
          stage = 5;
          // Open palette again and send EOF mid-picker -> must resolve `pendingAccessibleLineResolver(null)` without hanging!
          queueMicrotask(() => { stdin.write('/menu\n'); });
        } else if (stage === 5 && stdoutBuf.split('Enter number or filter text (blank to cancel): ').length >= 4) {
          stage = 6;
          queueMicrotask(() => { stdin.end(); });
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
      expect(stage).toBe(6);
      expect(stdoutBuf).toContain('GoodVibes Command Palette & Modals');
      expect(stdoutBuf).toContain('Model Workspace');
      expect(stdoutBuf).toContain('Session model set to "');
      // Zero ANSI escape sequences in `--accessible` output
      expect(stdoutBuf).not.toContain('\x1b[');
      // Selection lines ("1") NEVER leaked to `turn.send`; only the genuine prompt was dispatched!
      expect(sentPrompts).toEqual(['after-picker prompt']);
    }

    // (B) Single-chunk buffered input `/menu\n1\n1\n` + immediate EOF in `--accessible` mode:
    //     both `"1"` lines are consumed by the sequential pickers with ZERO leak to `turn.send`!
    {
      const dataDir = makeTmpDir('gv-r10-acc-buf-data-');
      const wsDir = makeTmpDir('gv-r10-acc-buf-ws-');
      const { driver, sentPrompts } = createCountingEchoDriver();
      const stdin = new PassThrough();
      let stdoutBuf = '';
      let sentBuffered = false;

      const code = await runCli({
        argv: ['--accessible', '--standalone'],
        cwd: wsDir,
        isTty: true,
        stdin,
        stdout: (chunk) => {
          stdoutBuf += chunk;
          if (!sentBuffered && stdoutBuf.includes('gv> ')) {
            sentBuffered = true;
            stdin.end('/menu\n1\n1\n');
          }
        },
        stderr: () => {},
        standaloneDaemonOptions: { dataDir, port: 0, customDrivers: [driver] },
      });

      expect(code).toBe(0);
      expect(stdoutBuf).toContain('Session model set to "');
      expect(sentPrompts).toEqual([]);
    }

    // (C) Verify `openInlineWorkspaceSummary('model')` routes through `invokePicker` with `readLine` & `stdin` (re-entrant `runWithModalPaused`)
    {
      const dataDir = makeTmpDir('gv-r10-acc-spy-data-');
      const wsDir = makeTmpDir('gv-r10-acc-spy-ws-');
      const { driver, sentPrompts } = createCountingEchoDriver();
      const stdin = new PassThrough();
      let stdoutBuf = '';
      let started = false;
      const pickerCalls: Array<{ readonly title: string; readonly hasReadLine: boolean; readonly hasStdin: boolean }> = [];

      const code = await runCli({
        argv: ['--accessible', '--standalone'],
        cwd: wsDir,
        isTty: true,
        stdin,
        stdout: (chunk) => {
          stdoutBuf += chunk;
          if (!started && stdoutBuf.includes('gv> ')) {
            started = true;
            stdin.write('/menu\n');
          } else if (stdoutBuf.includes('Session model set to "')) {
            stdin.end();
          }
        },
        stderr: () => {},
        pickerImpl: async (opts) => {
          pickerCalls.push({
            title: opts.title,
            hasReadLine: typeof opts.readLine === 'function',
            hasStdin: opts.stdin === stdin,
          });
          if (opts.title === 'GoodVibes Command Palette & Modals') {
            return opts.items.find((item) => item.id === '__modal:model') ?? null;
          }
          if (opts.title === 'Model Workspace') {
            return opts.items[0] ?? null;
          }
          return null;
        },
        standaloneDaemonOptions: { dataDir, port: 0, customDrivers: [driver] },
      });

      expect(code).toBe(0);
      expect(pickerCalls).toEqual([
        { title: 'GoodVibes Command Palette & Modals', hasReadLine: true, hasStdin: true },
        { title: 'Model Workspace', hasReadLine: true, hasStdin: true },
      ]);
      expect(stdoutBuf).toContain('Session model set to "');
      expect(sentPrompts).toEqual([]);
    }
  });
});
