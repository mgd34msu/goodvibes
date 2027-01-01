import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { TurnOutcome } from '@goodvibes/contracts/chunked-rpc';
import type { AgentDriver, DriverSession } from '@goodvibes/driver-core';
import { processName } from '@goodvibes/sandbox';
import { parseCliArgs, runCli } from './cli.ts';
import {
  NativeConversationIntakeJournal,
  validateIntakeBinding,
  type IntakeBinding,
} from './intake-journal.ts';
import type { runInteractivePicker } from './tui/palette.ts';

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

type FakeOutcome = Pick<TurnOutcome, 'state' | 'error'> & { readonly texts: readonly string[] };

interface FakeSessionMessage {
  readonly role: string;
  readonly content: string;
  readonly turnId?: string;
  readonly deliveryState?: string;
}

interface R12ReconcileDaemon {
  readonly url: string;
  readonly sessionId: string;
  /** The messages get the ids m0, m1 and so on. `outcomes` says what became of the replies to them. */
  readonly setMessages: (msgs: readonly FakeSessionMessage[], outcomes?: Readonly<Record<string, FakeOutcome>>) => void;
  readonly getTurnSendCalls: () => number;
  readonly resetTurnSendCalls: () => void;
  readonly stop: () => void;
}

function startR12ReconcileDaemon(dataDir: string, wsDir: string): R12ReconcileDaemon {
  const token = 'r12-reconcile-local-token';
  const sessionId = 'sess-r12-reconcile';
  const now = Date.now();
  let messages: readonly FakeSessionMessage[] = [];
  let outcomes: Readonly<Record<string, FakeOutcome>> = {};
  let turnSendCalls = 0;

  const baseSession = {
    id: sessionId,
    projectId: 'proj-r12',
    title: 'R12 Reconcile Session',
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

        if (msg.method === 'shell.snapshot') {
          replyOk({
            cursor: 1,
            permissionMode: 'jev-decides',
            autonomyLevel: 'medium',
            defaultDriver: 'native',
            providerDrivers: {},
            drivers: [],
            projects: [{ id: 'proj-r12', name: basename(wsDir) || 'workspace', path: wsDir, createdAt: now, updatedAt: now }],
            sessions: [baseSession],
            approvals: [],
            fleet: [],
            previews: [],
          });
          return;
        }
        if (msg.method === 'project.upsert') {
          replyOk({ id: 'proj-r12', name: basename(wsDir) || 'workspace', path: wsDir, createdAt: now, updatedAt: now });
          return;
        }
        if (msg.method === 'session.create') {
          replyOk(baseSession);
          return;
        }
        if (msg.method === 'session.detail') {
          replyOk({ cursor: 2, session: baseSession, messages: messages.map((message, i) => ({ id: `m${i}`, ...message })), queued: [], checkpoints: [] });
          return;
        }
        if (msg.method === 'turn.outcome') {
          const { texts, ...outcome } = outcomes[String(msg.params?.['messageId'])] ?? { state: 'gone', texts: [] };
          replyOk({ ...outcome, replies: texts.map((content, i) => ({ turnId: `t${i}`, messageId: `r${i}`, content })) });
          return;
        }
        if (msg.method === 'turn.send') {
          turnSendCalls += 1;
          const content = typeof msg.params?.['content'] === 'string' ? msg.params['content'] : '';
          const turnId = `turn-fresh-${turnSendCalls}`;
          replyOk({ queued: false, messageId: `msg-fresh-${turnSendCalls}`, turnId });
          queueMicrotask(() => {
            ws.send(JSON.stringify({
              kind: 'event',
              envelope: {
                seq: 10 + turnSendCalls * 2,
                eventId: `ev-done-${turnSendCalls}`,
                ts: Date.now(),
                sessionId,
                event: {
                  type: 'turn.completed',
                  turnId,
                  content: `fresh-reply:${content}`,
                },
              },
            }));
          });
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
    setMessages: (next, of = {}) => { messages = next; outcomes = of; },
    getTurnSendCalls: () => turnSendCalls,
    resetTurnSendCalls: () => { turnSendCalls = 0; },
    stop: () => { server.stop(true); },
  };
}

function createNoopDriver(): AgentDriver {
  return {
    id: 'native',
    displayName: 'GoodVibes Native (R12 Test)',
    capabilities: { streaming: true, tools: true, steer: true, rollback: true, usageProbe: false },
    async probeStatus() {
      return {
        id: 'native',
        displayName: 'GoodVibes Native (R12 Test)',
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

describe('intake resume and inline picker', () => {
  test('#1: --intake-resume tells of a failed, a stopped and a finished reply, knows none by a mismatched turnId or across a user boundary, and sends what was not sent', async () => {
    const dataDir = makeTmpDir('gv-r12-reconcile-data-');
    const wsDir = makeTmpDir('gv-r12-reconcile-ws-');
    const daemon = startR12ReconcileDaemon(dataDir, wsDir);
    const journal = new NativeConversationIntakeJournal(join(dataDir, 'headless-intake-journal.json'));
    const principal = process.env['USER']?.trim() || process.env['USERNAME']?.trim() || 'owner';
    const binding: IntakeBinding = validateIntakeBinding({
      endpoint: daemon.url,
      projectId: basename(wsDir) || 'workspace',
      workspace: wsDir,
      principalId: principal,
    });

    const clearJournal = (): void => {
      const existing = journal.get(binding);
      if (existing) {
        journal.remove(binding, existing.command.requestId, existing.command.inputId);
      }
    };

    try {
      // (A) A reply that failed ends the run as it would have ended while it waited
      journal.save(binding, {
        command: { requestId: 'req-failed', inputId: 'inp-failed', text: 'deploy now' },
        state: 'turn',
        sessionId: daemon.sessionId,
        turnId: 'turn-failed-1',
      }, null);
      daemon.setMessages([
        { role: 'user', content: 'deploy now', turnId: 'turn-failed-1' },
        { role: 'assistant', content: 'partial error output', turnId: 'turn-failed-1', deliveryState: 'failed' },
      ], { m0: { state: 'failed', error: 'boom', texts: ['partial error output'] } });
      let outFailed = '';
      const codeFailed = await runCli({
        argv: ['run', '--intake-resume', '--output=json'],
        cwd: wsDir,
        stdout: (s) => { outFailed += s; },
        stderr: () => {},
        standaloneDaemonOptions: { dataDir },
      });
      expect(codeFailed).toBe(1);
      expect(JSON.parse(outFailed)).toMatchObject({ ok: false, stopReason: 'error', content: 'partial error output', error: 'boom' });
      expect(daemon.getTurnSendCalls()).toBe(0);
      expect(journal.get(binding)).toBeUndefined();

      // (B) So does one that was stopped, with all that it had written before and after an instruction
      journal.save(binding, {
        command: { requestId: 'req-cancelled', inputId: 'inp-cancelled', text: 'deploy now' },
        state: 'turn',
        sessionId: daemon.sessionId,
        turnId: 'turn-cancel-1',
      }, null);
      daemon.setMessages([
        { role: 'user', content: 'deploy now', turnId: 'turn-cancel-1' },
        { role: 'assistant', content: 'cancelled fragment', turnId: 'turn-cancel-1', deliveryState: 'cancelled' },
      ], { m0: { state: 'cancelled', texts: ['cancelled fragment', 'and more'] } });
      let outCancelled = '';
      const codeCancelled = await runCli({
        argv: ['run', '--intake-resume', '--output=json'],
        cwd: wsDir,
        stdout: (s) => { outCancelled += s; },
        stderr: () => {},
        standaloneDaemonOptions: { dataDir },
      });
      expect(codeCancelled).toBe(130);
      expect(JSON.parse(outCancelled)).toMatchObject({ ok: false, stopReason: 'cancelled', content: 'cancelled fragment\n\nand more' });
      expect(daemon.getTurnSendCalls()).toBe(0);
      expect(journal.get(binding)).toBeUndefined();

      // (C) Mismatched `turnId`: prior-turn delivered reply with identical prompt text MUST NOT match!
      journal.save(binding, {
        command: { requestId: 'req-wrong-turn', inputId: 'inp-wrong-turn', text: 'same prompt text' },
        state: 'turn',
        sessionId: daemon.sessionId,
        turnId: 'turn-current-2',
      }, null);
      daemon.setMessages([
        { role: 'user', content: 'same prompt text', turnId: 'turn-prior-1' },
        { role: 'assistant', content: 'prior turn delivered reply', turnId: 'turn-prior-1', deliveryState: 'sent' },
        { role: 'user', content: 'same prompt text', turnId: 'turn-current-2' },
      ], { m0: { state: 'completed', texts: ['prior turn delivered reply'] } });
      let outWrongTurn = '';
      const codeWrongTurn = await runCli({
        argv: ['run', '--intake-resume', '--output=json'],
        cwd: wsDir,
        stdout: (s) => { outWrongTurn += s; },
        stderr: () => {},
        standaloneDaemonOptions: { dataDir },
      });
      expect(codeWrongTurn).toBe(3);
      expect(JSON.parse(outWrongTurn)).toMatchObject({ ok: false, stopReason: 'native-unknown' });
      expect(daemon.getTurnSendCalls()).toBe(0);
      expect(journal.get(binding)?.command.requestId).toBe('req-wrong-turn');
      clearJournal();

      // (D) Cross-user-boundary reply when `turnId` is absent MUST NOT match an assistant reply from a subsequent user turn!
      journal.save(binding, {
        command: { requestId: 'req-cross-turn', inputId: 'inp-cross-turn', text: 'first turn prompt' },
        state: 'processing',
        sessionId: daemon.sessionId,
      }, null);
      daemon.setMessages([
        { role: 'user', content: 'first turn prompt' },
        { role: 'user', content: 'unrelated second prompt' },
        { role: 'assistant', content: 'reply to unrelated second prompt', deliveryState: 'sent' },
      ], { m1: { state: 'completed', texts: ['reply to unrelated second prompt'] } });
      let outCrossTurn = '';
      const codeCrossTurn = await runCli({
        argv: ['run', '--intake-resume', '--output=json'],
        cwd: wsDir,
        stdout: (s) => { outCrossTurn += s; },
        stderr: () => {},
        standaloneDaemonOptions: { dataDir },
      });
      expect(codeCrossTurn).toBe(3);
      expect(JSON.parse(outCrossTurn)).toMatchObject({ ok: false, stopReason: 'native-unknown' });
      expect(daemon.getTurnSendCalls()).toBe(0);
      expect(journal.get(binding)?.command.requestId).toBe('req-cross-turn');
      clearJournal();

      // (E) Unsent `captured` record with pre-existing `sessionId` MUST NOT falsely reconcile against prior session history;
      //     instead it dispatches the turn normally and returns the fresh reply.
      journal.save(binding, {
        command: { requestId: 'req-captured', inputId: 'inp-captured', text: 'repeat question' },
        state: 'captured',
        sessionId: daemon.sessionId,
      }, null);
      daemon.setMessages([
        { role: 'user', content: 'repeat question' },
        { role: 'assistant', content: 'stale older answer', deliveryState: 'sent' },
      ]);
      let outCaptured = '';
      const codeCaptured = await runCli({
        argv: ['run', '--intake-resume', '--output=json'],
        cwd: wsDir,
        stdout: (s) => { outCaptured += s; },
        stderr: () => {},
        standaloneDaemonOptions: { dataDir },
      });
      expect(codeCaptured).toBe(0);
      const parsedCaptured = JSON.parse(outCaptured) as { ok?: boolean; stopReason?: string; content?: string };
      expect(parsedCaptured.ok).toBe(true);
      expect(parsedCaptured.stopReason).not.toBe('native-recorded');
      expect(parsedCaptured.content).toBe('fresh-reply:repeat question');
      expect(daemon.getTurnSendCalls()).toBe(1);
      expect(journal.get(binding)).toBeUndefined();
      daemon.resetTurnSendCalls();

      // (F) Genuine delivered `deliveryState: 'sent'` matching `turnId` succeeds as `native-recorded`
      journal.save(binding, {
        command: { requestId: 'req-sent-turn', inputId: 'inp-sent-turn', text: 'confirmed turn prompt' },
        state: 'turn',
        sessionId: daemon.sessionId,
        turnId: 'turn-ok-7',
      }, null);
      daemon.setMessages([
        { role: 'user', content: 'confirmed turn prompt', turnId: 'turn-ok-7' },
        { role: 'assistant', content: 'confirmed delivered answer', turnId: 'turn-ok-7', deliveryState: 'sent' },
      ], { m0: { state: 'completed', texts: ['confirmed delivered answer'] } });
      let outSentTurn = '';
      const codeSentTurn = await runCli({
        argv: ['run', '--intake-resume', '--output=json'],
        cwd: wsDir,
        stdout: (s) => { outSentTurn += s; },
        stderr: () => {},
        standaloneDaemonOptions: { dataDir },
      });
      expect(codeSentTurn).toBe(0);
      expect(JSON.parse(outSentTurn)).toMatchObject({
        ok: true,
        stopReason: 'native-recorded',
        sessionId: daemon.sessionId,
        content: 'confirmed delivered answer',
      });
      expect(daemon.getTurnSendCalls()).toBe(0);
      expect(journal.get(binding)).toBeUndefined();

      // (G) Genuine same-turn delivered reply when `turnId` is absent succeeds as `native-recorded`
      journal.save(binding, {
        command: { requestId: 'req-same-turn', inputId: 'inp-same-turn', text: 'no turnId prompt' },
        state: 'processing',
        sessionId: daemon.sessionId,
      }, null);
      daemon.setMessages([
        { role: 'user', content: 'no turnId prompt' },
        { role: 'assistant', content: 'same-turn delivered answer', deliveryState: 'sent' },
        { role: 'user', content: 'later prompt' },
        { role: 'assistant', content: 'later answer', deliveryState: 'sent' },
      ], { m0: { state: 'completed', texts: ['same-turn delivered answer'] }, m2: { state: 'completed', texts: ['later answer'] } });
      let outSameTurn = '';
      const codeSameTurn = await runCli({
        argv: ['run', '--intake-resume', '--output=json'],
        cwd: wsDir,
        stdout: (s) => { outSameTurn += s; },
        stderr: () => {},
        standaloneDaemonOptions: { dataDir },
      });
      expect(codeSameTurn).toBe(0);
      expect(JSON.parse(outSameTurn)).toMatchObject({
        ok: true,
        stopReason: 'native-recorded',
        sessionId: daemon.sessionId,
        content: 'same-turn delivered answer',
      });
      expect(daemon.getTurnSendCalls()).toBe(0);
      expect(journal.get(binding)).toBeUndefined();
    } finally {
      daemon.stop();
    }
  });

  test('#2: non-accessible --inline invokePicker preserves redraw/erase CSI sequences on raw out, while --accessible strips ANSI and goodvibes setup --accessible runs cleanly with zero ANSI escapes', async () => {
    // (A) Non-accessible `--inline` passes raw `out` to `invokePicker` so `\x1b[4A\x1b[J` reaches `out` intact
    const dataDirInline = makeTmpDir('gv-r12-inline-picker-data-');
    const wsDirInline = makeTmpDir('gv-r12-inline-picker-ws-');
    const stdinInline = new PassThrough();
    let inlineStdout = '';
    let pickerSeen = 0;

    const inlinePickerImpl: typeof runInteractivePicker = async (pickerOpts) => {
      pickerSeen += 1;
      pickerOpts.out('\x1b[4A\x1b[Jpicker-redraw-frame\n');
      return null;
    };

    let inlineSentMenu = false;
    let inlineSentQuit = false;
    const onInlineStdout = (chunk: string): void => {
      inlineStdout += chunk;
      if (!inlineSentMenu && inlineStdout.includes('Ctrl+K search and actions')) {
        inlineSentMenu = true;
        queueMicrotask(() => { stdinInline.write('/menu\n'); });
      } else if (pickerSeen > 0 && !inlineSentQuit && inlineStdout.includes('picker-redraw-frame')) {
        inlineSentQuit = true;
        queueMicrotask(() => { stdinInline.write('/quit\n'); });
      }
    };

    const origTerm = process.env['TERM'];
    process.env['TERM'] = 'xterm-256color';
    let inlineCode: number;
    try {
      inlineCode = await runCli({
        argv: ['--inline', '--standalone'],
        cwd: wsDirInline,
        isTty: true,
        stdin: stdinInline,
        stdout: onInlineStdout,
        stderr: () => {},
        pickerImpl: inlinePickerImpl,
        standaloneDaemonOptions: { dataDir: dataDirInline, port: 0, customDrivers: [createNoopDriver()] },
      });
    } finally {
      if (origTerm === undefined) delete process.env['TERM'];
      else process.env['TERM'] = origTerm;
    }
    expect(inlineCode).toBe(0);
    expect(pickerSeen).toBe(1);
    expect(inlineStdout).toContain('\x1b[4A\x1b[Jpicker-redraw-frame\n');

    // (B) Accessible `--inline` STILL routes `invokePicker.out` through `writeInline` so ANSI escapes are stripped
    const dataDirAcc = makeTmpDir('gv-r12-acc-picker-data-');
    const wsDirAcc = makeTmpDir('gv-r12-acc-picker-ws-');
    const stdinAcc = new PassThrough();
    let accStdout = '';
    let accPickerSeen = 0;
    let accStage = 0;

    const accPickerImpl: typeof runInteractivePicker = async (pickerOpts) => {
      accPickerSeen += 1;
      pickerOpts.out('\x1b[4A\x1b[Jaccessible-sanitized-frame\n');
      return null;
    };

    const onAccStdout = (chunk: string): void => {
      accStdout += chunk;
      if (accStage === 0 && accStdout.includes('gv> ')) {
        accStage = 1;
        queueMicrotask(() => { stdinAcc.write('/menu\n'); });
      } else if (accStage === 1 && accStdout.includes('accessible-sanitized-frame')) {
        accStage = 2;
        queueMicrotask(() => { stdinAcc.write('/quit\n'); });
      }
    };

    const accCode = await runCli({
      argv: ['--accessible', '--standalone'],
      cwd: wsDirAcc,
      isTty: true,
      stdin: stdinAcc,
      stdout: onAccStdout,
      stderr: () => {},
      pickerImpl: accPickerImpl,
      standaloneDaemonOptions: { dataDir: dataDirAcc, port: 0, customDrivers: [createNoopDriver()] },
    });
    expect(accCode).toBe(0);
    expect(accPickerSeen).toBe(1);
    expect(accStdout).toContain('accessible-sanitized-frame');
    expect(accStdout).not.toContain('\x1b');

    // (C) `goodvibes setup --accessible` runs real numbered accessible pickers with zero ANSI escapes
    const dataDirSetup = makeTmpDir('gv-r12-setup-acc-data-');
    const wsDirSetup = makeTmpDir('gv-r12-setup-acc-ws-');
    const stdinSetup = new PassThrough();
    let setupStdout = '';
    let setupStage = 0;

    const onSetupStdout = (chunk: string): void => {
      setupStdout += chunk;
      if (setupStage === 0 && setupStdout.includes('GoodVibes Quick Setup (1/2)') && setupStdout.includes('Enter number or filter text')) {
        setupStage = 1;
        queueMicrotask(() => { stdinSetup.write('1\n'); });
      } else if (setupStage === 1 && setupStdout.includes('GoodVibes Quick Setup (2/2)') && setupStdout.split('Enter number or filter text').length >= 3) {
        setupStage = 2;
        queueMicrotask(() => { stdinSetup.write('2\n'); });
      }
    };

    const setupCode = await runCli({
      argv: ['setup', '--accessible', '--standalone'],
      cwd: wsDirSetup,
      isTty: true,
      stdin: stdinSetup,
      stdout: onSetupStdout,
      stderr: () => {},
      standaloneDaemonOptions: { dataDir: dataDirSetup, port: 0, customDrivers: [createNoopDriver()] },
    });
    expect(setupCode).toBe(0);
    expect(setupStage).toBe(2);
    expect(setupStdout).toContain('GoodVibes Quick Setup (1/2)');
    expect(setupStdout).toContain('GoodVibes Quick Setup (2/2)');
    expect(setupStdout).toMatch(/Permission mode: +ask/);
    expect(setupStdout).not.toContain('\x1b');

    // (D) `goodvibes setup --no-color` passes plain no-color theme to both pickers
    const dataDirNoColor = makeTmpDir('gv-r12-setup-nocolor-data-');
    const wsDirNoColor = makeTmpDir('gv-r12-setup-nocolor-ws-');
    const observedCalls: Array<{ accessible?: boolean | undefined; accent?: string | undefined; themeId?: string | undefined }> = [];
    const noColorPickerImpl: typeof runInteractivePicker = async (pickerOpts) => {
      observedCalls.push({
        accessible: pickerOpts.accessible,
        accent: pickerOpts.theme?.accent,
        themeId: pickerOpts.theme?.id,
      });
      return null;
    };
    const origTermNoColor = process.env['TERM'];
    process.env['TERM'] = 'xterm-256color';
    let noColorCode: number;
    try {
      noColorCode = await runCli({
        argv: ['setup', '--no-color', '--standalone'],
        cwd: wsDirNoColor,
        isTty: true,
        stdout: () => {},
        stderr: () => {},
        pickerImpl: noColorPickerImpl,
        standaloneDaemonOptions: { dataDir: dataDirNoColor, port: 0, customDrivers: [createNoopDriver()] },
      });
    } finally {
      if (origTermNoColor === undefined) delete process.env['TERM'];
      else process.env['TERM'] = origTermNoColor;
    }
    expect(noColorCode).toBe(0);
    expect(observedCalls).toHaveLength(2);
    for (const call of observedCalls) {
      expect(call.accessible).toBe(false);
      expect(call.themeId).toBe('plain');
      expect(call.accent).toBe('');
    }
  });

  test('#3: --host/--hostname rejects backslashes, control characters, and URL component smuggling while accepting valid hostnames and IPv6 literals', async () => {
    const invalidHosts = [
      '127.0.0.1\\evil',
      '127.0.0.1\\@evil.com',
      '127.0.0.1\x00',
      '127.0.0.1\x1b[31m',
      '127.0.0.1\x7f',
      'local\x07host',
      'local\nhost',
      'user@127.0.0.1',
      '127.0.0.1?q=1',
      '127.0.0.1#frag',
      '127.0.0.1/path',
    ];

    for (const bad of invalidHosts) {
      const parsed = parseCliArgs(['run', '--intake-status', '--host', bad, '--port', '4878']);
      expect(parsed.parseError, `expected parseError for host ${JSON.stringify(bad)}`).toBeDefined();
      expect(parsed.parseError, `expected Invalid --hostname for ${JSON.stringify(bad)}`).toContain('Invalid --hostname');
    }

    // End-to-end CLI invocation with backslash host returns exit code 2 (`usage_error`)
    const dataDir = makeTmpDir('gv-r12-host-data-');
    const wsDir = makeTmpDir('gv-r12-host-ws-');
    let cliOut = '';
    const cliCode = await runCli({
      argv: ['run', '--intake-status', '--host', '127.0.0.1\\evil', '--port', '4878', '--output=json'],
      cwd: wsDir,
      stdout: (s) => { cliOut += s; },
      stderr: () => {},
      standaloneDaemonOptions: { dataDir },
    });
    expect(cliCode).toBe(2);
    expect(JSON.parse(cliOut)).toMatchObject({ ok: false, stopReason: 'usage_error' });

    // Valid hostnames and IPv6 literals continue to parse cleanly
    for (const good of ['127.0.0.1', 'localhost', '::1', '[::1]', 'daemon.internal']) {
      const parsed = parseCliArgs(['run', '--intake-status', '--host', good, '--port', '4878']);
      expect(parsed.parseError, `expected valid host ${good}`).toBeUndefined();
      expect(parsed.hostname, `expected hostname ${good}`).toBe(good);
    }
  });

  test('several runs of one folder are kept beside each other, and one that another process works on is not cut off', () => {
    const dir = makeTmpDir('gv-r12-dup-journal-');
    const journalPath = join(dir, 'headless-intake-journal.json');
    const journal = new NativeConversationIntakeJournal(journalPath);
    const binding: IntakeBinding = validateIntakeBinding({
      endpoint: 'http://127.0.0.1:4878',
      projectId: 'proj-dup',
      workspace: dir,
      principalId: 'owner',
    });

    const dupPayload = {
      version: 1,
      records: [
        {
          binding,
          // As 4.4.0 wrote it: without the process.
          command: { requestId: 'req-1', inputId: 'inp-1', text: 'the oldest' },
          state: 'captured',
          updatedAt: '2026-12-24T10:00:00.000Z',
        },
        {
          binding: { ...binding, endpoint: 'http://127.0.0.1:4878/' },
          command: { requestId: 'req-2', inputId: 'inp-2', text: 'its process has ended' },
          state: 'processing',
          updatedAt: '2026-12-24T11:00:00.000Z',
          process: `${process.pid}-1`,
        },
        {
          binding,
          command: { requestId: 'req-3', inputId: 'inp-3', text: 'its process still works' },
          state: 'processing',
          updatedAt: '2026-12-24T12:00:00.000Z',
          process: processName(process.ppid),
        },
      ],
    };
    writeFileSync(journalPath, JSON.stringify(dupPayload, null, 2), 'utf8');
    expect(journal.cutOff(binding).map((record) => record.command.requestId)).toEqual(['req-2', 'req-1']);

    journal.save(binding, { command: { requestId: 'req-4', inputId: 'inp-4', text: 'the next' }, state: 'captured' }, null);
    expect(journal.inspectStatus(binding)).toMatchObject({ runs: 3, record: { command: { requestId: 'req-4' } } });
    expect(journal.remove(binding, 'req-4', 'inp-4')).toBe(true);
    expect(journal.get(binding)?.command.requestId).toBe('req-2');
  });
});
