// Proves: The headless CLI `run` contract (runHeadlessCommand, runWithHeadlessTimeout, executeHeadlessTurn,
// executeNativeHeadless, writeNativeHeadlessResult, createHeadlessPermissionInput) preserves its documented
// NDJSON framing (`SESSION`, `STREAM_DELTA`, `TURN_RESULT`, `schemaVersion`), `--omit-accumulated`,
// `--answer-permissions` stdin flow, and exit-code/stopReason semantics (`0`, `1`/`max_turns`, `2`/`invalid-input`,
// `3`/`turn-unsettled`, `124`/`timeout`, `130`/`cancelled`).
// Red when: A headless script receives broken NDJSON frames or wrong `schemaVersion`, `--omit-accumulated`
// leaks accumulated text, `--answer-permissions` approves on EOF or drops valid answers, `--max-turns` fails
// to stop tool loops with exit 1 / `max_turns`, `--timeout` fails to exit 124 / `timeout`, invalid input fails
// to exit 2 / `invalid-input`, an unsettled turn fails to exit 3 / `turn-unsettled`, or cancellation fails
// to exit 130 / `cancelled`.

import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { ConfigManager } from '@goodvibes/engine/platform/platform/config';
import type { TurnEvent } from '@goodvibes/engine/platform/events';
import type { PermissionPromptRequest } from '@goodvibes/engine/platform/platform/permissions';
import { createEventEnvelope, RuntimeEventBus } from '../platform/src/platform/runtime/events/index.js';
import {
  announceHeadlessSession,
  executeHeadlessTurn,
  runHeadlessCommand,
  type HeadlessCommandRuntime,
  type HeadlessTurnContext,
} from '../terminal-shell/src/native/headless-command.js';
import {
  createHeadlessPermissionInput,
  HEADLESS_SCHEMA_VERSION,
  headlessRunFlagErrors,
} from '../terminal-shell/src/native/headless-turn-events.js';
import {
  executeNativeHeadless,
  runWithHeadlessTimeout,
  writeNativeHeadlessResult,
} from '../terminal-shell/src/native/native-headless.js';
import { headlessInvocationFromFlags } from '../terminal-shell/src/native/native-headless-options.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

/** Capture all writes to `process.stdout.write` for the duration of `fn`, restoring it on exit. */
async function captureStdout<T>(fn: () => Promise<T>): Promise<{ readonly result: T; readonly stdout: string }> {
  const chunks: string[] = [];
  const originalWrite = process.stdout.write.bind(process.stdout);
  const patchedWrite = (
    chunk: string | Uint8Array,
    encodingOrCb?: BufferEncoding | ((error?: Error | null) => void),
    cb?: (error?: Error | null) => void,
  ): boolean => {
    chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    const done = typeof encodingOrCb === 'function' ? encodingOrCb : cb;
    if (done) done(null);
    return true;
  };
  process.stdout.write = patchedWrite as typeof process.stdout.write;
  try {
    const result = await fn();
    return { result, stdout: chunks.join('') };
  } finally {
    process.stdout.write = originalWrite;
  }
}

function emitTurnEvent(bus: RuntimeEventBus, event: TurnEvent, sessionId = 'sess-headless-310'): void {
  bus.emit('turn', createEventEnvelope(event.type, event, { sessionId, source: 'orchestrator' }));
}

function makeTurnContext(options: {
  readonly bus: RuntimeEventBus;
  readonly handleUserInput: (prompt: string) => Promise<void>;
  readonly onAbort?: (() => void) | undefined;
}): HeadlessTurnContext {
  return {
    runtimeBus: options.bus,
    orchestrator: {
      abort: () => {
        options.onAbort?.();
      },
      bindNativeConversationProject: () => {},
      handleUserInput: options.handleUserInput,
    },
    runtime: { sessionId: 'sess-headless-310', model: 'test:model-1', provider: 'test' },
    permissionPromptRef: {
      requestPermission: async () => ({ approved: false, remember: false }),
    },
    uiServices: {
      agents: {
        contractRunner: null,
        agentManager: {
          list: () => [],
          getStatus: () => null,
          cancel: () => false,
          join: async () => {},
        },
      },
    },
  };
}

function makeCommandRuntime(options: {
  readonly outputFormat: string;
  readonly prompt?: string | undefined;
  readonly promptFile?: string | undefined;
  readonly positionals?: readonly string[] | undefined;
  readonly workingDirectory?: string | undefined;
}): HeadlessCommandRuntime {
  const root = mkdtempSync(join(tmpdir(), 'gv-headless-cmd-'));
  tempDirs.push(root);
  const workDir = options.workingDirectory ?? root;
  const configManager = new ConfigManager({ configDir: join(root, 'config'), homeDir: root, workingDir: workDir, surfaceRoot: 'tui', ownsDaemonTier: true });
  return {
    cli: {
      flags: {
        outputFormat: options.outputFormat,
        ...(options.prompt === undefined ? {} : { prompt: options.prompt }),
        ...(options.promptFile === undefined ? {} : { promptFile: options.promptFile }),
      },
      commandArgs: [],
      positionals: options.positionals ?? [],
    },
    configManager,
    homeDirectory: root,
    workingDirectory: workDir,
  };
}

describe('headless CLI run contract (v3.10.0)', () => {
  test('--output json and --output stream-json NDJSON framing (SESSION, STREAM_DELTA, TURN_RESULT, schemaVersion) and --omit-accumulated', async () => {
    const runWithFormat = async (format: 'json' | 'stream-json', omitAccumulated: boolean) => {
      const bus = new RuntimeEventBus();
      const ctx = makeTurnContext({
        bus,
        handleUserInput: async () => {
          emitTurnEvent(bus, { type: 'STREAM_DELTA', turnId: 'turn-1', content: 'Hello ', accumulated: 'Hello ' });
          emitTurnEvent(bus, { type: 'STREAM_DELTA', turnId: 'turn-1', content: 'world', accumulated: 'Hello world' });
          emitTurnEvent(bus, {
            type: 'LLM_RESPONSE_RECEIVED',
            turnId: 'turn-1',
            provider: 'test',
            model: 'test:model-1',
            contentSummary: 'Hello world',
            toolCallCount: 0,
            inputTokens: 120,
            outputTokens: 14,
            costUsdCents: 0.5,
          });
          emitTurnEvent(bus, {
            type: 'TURN_COMPLETED',
            turnId: 'turn-1',
            response: 'Hello world',
            stopReason: 'completed',
          });
          await Promise.resolve();
        },
      });
      const runtime = makeCommandRuntime({ outputFormat: format, prompt: 'say hello' });
      runtime.configManager.set('permissions.mode', 'ask-me');
      return captureStdout(() =>
        runHeadlessCommand(runtime, 'submit', {
          run: async (prompt, _mode, signal) => {
            announceHeadlessSession(
              { runtime: ctx.runtime, permissions: { getMode: () => 'ask-me' } },
              runtime.workingDirectory,
              format,
              runtime.configManager,
            );
            return executeHeadlessTurn(ctx, prompt ?? '', signal, format, { omitAccumulated });
          },
          write: (result, fmt, out) => writeNativeHeadlessResult(result, fmt, out, false, () => {}),
        }),
      );
    };

    // 1. --output stream-json with default accumulated field
    const streamRun = await runWithFormat('stream-json', false);
    expect(streamRun.result).toBe(0);
    const streamFrames = streamRun.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(streamFrames.map((frame) => frame['type'])).toEqual([
      'SESSION',
      'STREAM_DELTA',
      'STREAM_DELTA',
      'USAGE',
      'TURN_RESULT',
    ]);
    for (const frame of streamFrames) {
      expect(frame['schemaVersion']).toBe(HEADLESS_SCHEMA_VERSION);
    }
    expect(streamFrames[0]).toMatchObject({
      type: 'SESSION',
      sessionId: 'sess-headless-310',
      model: 'test:model-1',
      provider: 'test',
      permissionMode: 'ask-me',
      chosenMode: 'ask-me',
    });
    expect(streamFrames[1]).toMatchObject({ type: 'STREAM_DELTA', content: 'Hello ', accumulated: 'Hello ' });
    expect(streamFrames[2]).toMatchObject({ type: 'STREAM_DELTA', content: 'world', accumulated: 'Hello world' });
    expect(streamFrames[4]).toMatchObject({
      type: 'TURN_RESULT',
      schemaVersion: HEADLESS_SCHEMA_VERSION,
      ok: true,
      stopReason: 'completed',
      response: 'Hello world',
      sessionId: 'sess-headless-310',
      usage: { modelCalls: 1, inputTokens: 120, outputTokens: 14, cacheReadTokens: 0, cacheWriteTokens: 0, costUsdCents: 0.5 },
    });

    // 2. --output stream-json with --omit-accumulated
    const omittedRun = await runWithFormat('stream-json', true);
    expect(omittedRun.result).toBe(0);
    const omittedDeltas = omittedRun.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((frame) => frame['type'] === 'STREAM_DELTA');
    expect(omittedDeltas).toHaveLength(2);
    expect(omittedDeltas[0]).toEqual({ schemaVersion: HEADLESS_SCHEMA_VERSION, type: 'STREAM_DELTA', content: 'Hello ' });
    expect('accumulated' in omittedDeltas[0]!).toBe(false);
    expect(omittedDeltas[1]).toEqual({ schemaVersion: HEADLESS_SCHEMA_VERSION, type: 'STREAM_DELTA', content: 'world' });
    expect('accumulated' in omittedDeltas[1]!).toBe(false);

    // 3. --output json emits a single JSON document (no intermediate frames or `type`)
    const jsonRun = await runWithFormat('json', false);
    expect(jsonRun.result).toBe(0);
    const jsonLines = jsonRun.stdout.trim().split('\n');
    expect(jsonLines).toHaveLength(1);
    const jsonPayload = JSON.parse(jsonLines[0]!) as Record<string, unknown>;
    expect('type' in jsonPayload).toBe(false);
    expect(jsonPayload).toMatchObject({
      schemaVersion: HEADLESS_SCHEMA_VERSION,
      ok: true,
      stopReason: 'completed',
      response: 'Hello world',
      sessionId: 'sess-headless-310',
    });
  });

  test('--answer-permissions flag validation and PERMISSION_ANSWER stdin flow (approve, deny, reject malformed, refuse on EOF)', async () => {
    // Flag contract: requires stream-json and cannot share stdin with --prompt-file -
    expect(headlessRunFlagErrors({ answerPermissions: true }, 'run', 'json')).toHaveLength(1);
    expect(headlessRunFlagErrors({ answerPermissions: true, promptFile: '-' }, 'run', 'stream-json')).toHaveLength(1);
    expect(headlessRunFlagErrors({ answerPermissions: true }, 'run', 'stream-json')).toEqual([]);

    const stdin = new PassThrough();
    const emitted: Record<string, unknown>[] = [];
    const controller = new AbortController();
    const permissionInput = createHeadlessPermissionInput({
      input: stdin,
      emit: (frame) => emitted.push(frame),
      signal: controller.signal,
    });

    const makePromptRequest = (callId: string, tool: string, summary: string): PermissionPromptRequest => ({
      callId,
      tool,
      args: { command: 'rm -rf tmp' },
      category: 'execute',
      analysis: {
        classification: 'shell-command',
        riskLevel: 'high',
        summary,
        reasons: ['Shell execution'],
      },
    });

    try {
      // Approve flow + unrelated line ignored + malformed answers rejected
      const approvePromise = permissionInput.prompt(makePromptRequest('call-approve', 'exec', 'Run build script'));
      expect(emitted.at(-1)).toMatchObject({
        type: 'PERMISSION_PROMPT',
        callId: 'call-approve',
        tool: 'exec',
        category: 'execute',
        riskLevel: 'high',
        summary: 'Run build script',
      });

      stdin.write('not json at all\n');
      stdin.write('{"type":"OTHER_EVENT","callId":"call-approve"}\n');
      stdin.write('{"type":"PERMISSION_ANSWER","callId":123,"approved":true}\n');
      stdin.write('{"type":"PERMISSION_ANSWER","callId":"call-approve","approved":"yes"}\n');
      stdin.write('{"type":"PERMISSION_ANSWER","callId":"unknown-call","approved":true}\n');
      stdin.write('{"type":"PERMISSION_ANSWER","callId":"call-approve","approved":true,"remember":true}\n');

      const approved = await approvePromise;
      expect(approved).toEqual({ approved: true, remember: true });
      const rejections = emitted.filter((frame) => frame['type'] === 'PERMISSION_ANSWER_REJECTED');
      expect(rejections).toHaveLength(3);
      expect(emitted.find((frame) => frame['type'] === 'PERMISSION_ANSWERED' && frame['callId'] === 'call-approve')).toMatchObject({
        type: 'PERMISSION_ANSWERED',
        callId: 'call-approve',
        approved: true,
      });

      // Deny flow with note
      const denyPromise = permissionInput.prompt(makePromptRequest('call-deny', 'exec', 'Push to origin'));
      stdin.write('{"type":"PERMISSION_ANSWER","callId":"call-deny","approved":false,"note":"Dry run only"}\n');
      const denied = await denyPromise;
      expect(denied).toEqual({ approved: false, remember: false, reason: 'Dry run only' });

      // EOF refuses pending prompt — never approves by silence
      const eofPromise = permissionInput.prompt(makePromptRequest('call-eof', 'exec', 'Delete branch'));
      stdin.end();
      const eofDecision = await eofPromise;
      expect(eofDecision.approved).toBe(false);
      expect(eofDecision.reason).toContain('call-eof');
    } finally {
      permissionInput.dispose();
    }

    // R18 C-6: a valid PERMISSION_ANSWER without a trailing newline before EOF is flushed and honored,
    // while any still-unanswered pending prompt on the same stream is still refused on EOF.
    const eofNoNewlineStdin = new PassThrough();
    const eofNoNewlineEmitted: Record<string, unknown>[] = [];
    const eofNoNewlineInput = createHeadlessPermissionInput({
      input: eofNoNewlineStdin,
      emit: (frame) => eofNoNewlineEmitted.push(frame),
      signal: new AbortController().signal,
    });
    try {
      const answeredNoNl = eofNoNewlineInput.prompt(makePromptRequest('call-eof-answer', 'exec', 'Run migration'));
      const unansweredAtEof = eofNoNewlineInput.prompt(makePromptRequest('call-eof-unanswered', 'exec', 'Drop table'));
      // Split multi-byte UTF-8 note across chunks without a trailing newline before EOF.
      const payload = Buffer.from('{"type":"PERMISSION_ANSWER","callId":"call-eof-answer","approved":true,"note":"ok — verified"}', 'utf8');
      const emDashOffset = payload.indexOf(0xe2);
      eofNoNewlineStdin.write(payload.subarray(0, emDashOffset + 1));
      eofNoNewlineStdin.end(payload.subarray(emDashOffset + 1));

      const approvedAtEof = await answeredNoNl;
      expect(approvedAtEof).toEqual({ approved: true, remember: false, reason: 'ok — verified' });
      expect(eofNoNewlineEmitted.find((f) => f['type'] === 'PERMISSION_ANSWERED' && f['callId'] === 'call-eof-answer')).toMatchObject({
        type: 'PERMISSION_ANSWERED',
        callId: 'call-eof-answer',
        approved: true,
      });

      const refusedAtEof = await unansweredAtEof;
      expect(refusedAtEof.approved).toBe(false);
      expect(refusedAtEof.reason).toContain('call-eof-unanswered');
    } finally {
      eofNoNewlineInput.dispose();
    }

    // Wiring check inside executeHeadlessTurn: `answerPermissions: true` installs the stdin prompt handler
    const bus = new RuntimeEventBus();
    const originalPrompt = async () => ({ approved: true, remember: false });
    const ctx = makeTurnContext({
      bus,
      handleUserInput: async () => {
        emitTurnEvent(bus, { type: 'TURN_COMPLETED', turnId: 'turn-perm', response: 'Done', stopReason: 'completed' });
        await Promise.resolve();
      },
    });
    ctx.permissionPromptRef.requestPermission = originalPrompt;
    const wired = await captureStdout(() =>
      executeHeadlessTurn(ctx, 'check permission wiring', new AbortController().signal, 'stream-json', { answerPermissions: true }),
    );
    expect(wired.result.exitCode).toBe(0);
    expect(ctx.permissionPromptRef.answersHere).toBe(true);
    expect(ctx.permissionPromptRef.requestPermission).not.toBe(originalPrompt);
  });

  test('--max-turns stops a tool loop with exit 1 and stopReason max_turns (and allows finishing within the limit)', async () => {
    expect(headlessInvocationFromFlags({ maxTurns: '2' })).toEqual({ mode: 'submit', errors: [], run: { maxTurns: 2 } });
    expect(headlessInvocationFromFlags({ maxTurns: '0' }).errors).toHaveLength(1);
    expect(headlessInvocationFromFlags({ maxTurns: 'two' }).errors).toHaveLength(1);

    // Exceeding --max-turns while the model still requests tool calls stops with exit 1 / max_turns
    const busOver = new RuntimeEventBus();
    let aborted = false;
    const ctxOver = makeTurnContext({
      bus: busOver,
      onAbort: () => {
        aborted = true;
      },
      handleUserInput: async () => {
        emitTurnEvent(busOver, {
          type: 'LLM_RESPONSE_RECEIVED',
          turnId: 'turn-1',
          provider: 'test',
          model: 'test:model-1',
          contentSummary: '',
          toolCallCount: 1,
          inputTokens: 50,
          outputTokens: 10,
        });
        emitTurnEvent(busOver, {
          type: 'LLM_RESPONSE_RECEIVED',
          turnId: 'turn-1',
          provider: 'test',
          model: 'test:model-1',
          contentSummary: '',
          toolCallCount: 2,
          inputTokens: 60,
          outputTokens: 12,
        });
        await Promise.resolve();
        // Orchestrator cancellation emits TURN_CANCEL; observer overrides it with max_turns / exit 1.
        emitTurnEvent(busOver, { type: 'TURN_CANCEL', turnId: 'turn-1', reason: 'aborted', stopReason: 'cancelled' });
        await Promise.resolve();
      },
    });
    const overResult = await executeHeadlessTurn(ctxOver, 'keep calling tools', new AbortController().signal, 'json', { maxTurns: 2 });
    expect(aborted).toBe(true);
    expect(overResult.exitCode).toBe(1);
    expect(overResult.stopReason).toBe('max_turns');
    expect(overResult.error).toContain('--max-turns 2');

    // Control: final 2nd response has toolCallCount 0 and settles cleanly with exit 0
    const busWithin = new RuntimeEventBus();
    let abortedWithin = false;
    const ctxWithin = makeTurnContext({
      bus: busWithin,
      onAbort: () => {
        abortedWithin = true;
      },
      handleUserInput: async () => {
        emitTurnEvent(busWithin, {
          type: 'LLM_RESPONSE_RECEIVED',
          turnId: 'turn-2',
          provider: 'test',
          model: 'test:model-1',
          contentSummary: '',
          toolCallCount: 1,
          inputTokens: 40,
          outputTokens: 8,
        });
        emitTurnEvent(busWithin, {
          type: 'LLM_RESPONSE_RECEIVED',
          turnId: 'turn-2',
          provider: 'test',
          model: 'test:model-1',
          contentSummary: 'Final answer',
          toolCallCount: 0,
          inputTokens: 45,
          outputTokens: 9,
        });
        emitTurnEvent(busWithin, {
          type: 'TURN_COMPLETED',
          turnId: 'turn-2',
          response: 'Final answer',
          stopReason: 'completed',
        });
        await Promise.resolve();
      },
    });
    const withinResult = await executeHeadlessTurn(ctxWithin, 'finish in two', new AbortController().signal, 'json', { maxTurns: 2 });
    expect(abortedWithin).toBe(false);
    expect(withinResult.exitCode).toBe(0);
    expect(withinResult.stopReason).toBe('completed');
    expect(withinResult.response).toBe('Final answer');
  });

  test('--timeout exits 124 with stopReason timeout, while outer cancellation exits 130 with stopReason cancelled', async () => {
    expect(headlessInvocationFromFlags({ timeout: '90s' })).toEqual({ mode: 'submit', errors: [], run: { timeoutMs: 90_000 } });
    expect(headlessInvocationFromFlags({ timeout: '5m' })).toEqual({ mode: 'submit', errors: [], run: { timeoutMs: 300_000 } });
    expect(headlessInvocationFromFlags({ timeout: '2147483647ms' })).toEqual({ mode: 'submit', errors: [], run: { timeoutMs: 2_147_483_647 } });
    expect(headlessInvocationFromFlags({ timeout: '0' }).errors).toHaveLength(1);
    expect(headlessInvocationFromFlags({ timeout: '-5s' }).errors).toHaveLength(1);
    // C2-7: durations exceeding the signed 32-bit setTimeout maximum (2147483647ms) are refused instead of overflowing to 1ms.
    expect(headlessInvocationFromFlags({ timeout: '2147483648ms' }).errors).toHaveLength(1);
    expect(headlessInvocationFromFlags({ timeout: '2147483647.6ms' }).errors).toHaveLength(1);
    expect(headlessInvocationFromFlags({ timeout: '999999h' }).errors).toHaveLength(1);

    // 1. Deadline fires -> runWithHeadlessTimeout returns exit 124 / stopReason 'timeout'
    const busTimeout = new RuntimeEventBus();
    let releaseHungTurn: (() => void) | undefined;
    let timeoutAborted = false;
    const ctxTimeout = makeTurnContext({
      bus: busTimeout,
      onAbort: () => {
        timeoutAborted = true;
        releaseHungTurn?.();
      },
      handleUserInput: () =>
        new Promise<void>((resolve) => {
          releaseHungTurn = resolve;
        }),
    });
    const timedOut = await runWithHeadlessTimeout(new AbortController().signal, 15, (signal) =>
      executeHeadlessTurn(ctxTimeout, 'slow task', signal, 'json'),
    );
    expect(timeoutAborted).toBe(true);
    expect(timedOut.exitCode).toBe(124);
    expect(timedOut.stopReason).toBe('timeout');
    expect(timedOut.error).toContain('--timeout');

    // 2. Outer signal cancels before deadline -> exit 130 / stopReason 'cancelled'
    const busCancel = new RuntimeEventBus();
    const outer = new AbortController();
    let releaseCancelledTurn: (() => void) | undefined;
    const ctxCancel = makeTurnContext({
      bus: busCancel,
      onAbort: () => {
        emitTurnEvent(busCancel, { type: 'TURN_CANCEL', turnId: 'turn-cancel', reason: 'cancelled', stopReason: 'cancelled' });
        queueMicrotask(() => releaseCancelledTurn?.());
      },
      handleUserInput: () =>
        new Promise<void>((resolve) => {
          releaseCancelledTurn = resolve;
          queueMicrotask(() => outer.abort());
        }),
    });
    const cancelled = await runWithHeadlessTimeout(outer.signal, 60_000, (signal) =>
      executeHeadlessTurn(ctxCancel, 'cancelled task', signal, 'json'),
    );
    expect(cancelled.exitCode).toBe(130);
    expect(cancelled.stopReason).toBe('cancelled');

    // 3. Pre-aborted signal short-circuits executeHeadlessTurn with exit 130 / stopReason 'cancelled'
    const preAborted = new AbortController();
    preAborted.abort();
    const immediateCancel = await executeHeadlessTurn(
      makeTurnContext({ bus: new RuntimeEventBus(), handleUserInput: async () => {} }),
      'never runs',
      preAborted.signal,
      'json',
    );
    expect(immediateCancel.exitCode).toBe(130);
    expect(immediateCancel.stopReason).toBe('cancelled');
  });

  test('invalid usage and missing prompt exit 2 with stopReason invalid-input', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-headless-prompt-'));
    tempDirs.push(dir);
    const promptPath = join(dir, 'prompt.txt');
    writeFileSync(promptPath, 'Prompt from file');

    // 1. Both --prompt and --prompt-file -> exit 2 / invalid-input via runHeadlessCommand
    const bothRuntime = makeCommandRuntime({
      outputFormat: 'json',
      prompt: 'inline prompt',
      promptFile: promptPath,
      workingDirectory: dir,
    });
    let ranPolicy = false;
    const bothRun = await captureStdout(() =>
      runHeadlessCommand(bothRuntime, 'submit', {
        run: async () => {
          ranPolicy = true;
          return { exitCode: 0, response: 'unexpected', stopReason: 'completed' };
        },
        write: (result, fmt, out) => writeNativeHeadlessResult(result, fmt, out, false, () => {}),
      }),
    );
    expect(ranPolicy).toBe(false);
    expect(bothRun.result).toBe(2);
    expect(JSON.parse(bothRun.stdout.trim())).toMatchObject({
      schemaVersion: HEADLESS_SCHEMA_VERSION,
      ok: false,
      stopReason: 'invalid-input',
    });

    // 2. Unreadable --prompt-file -> exit 2 / invalid-input
    const missingFileRuntime = makeCommandRuntime({
      outputFormat: 'json',
      promptFile: join(dir, 'does-not-exist.txt'),
      workingDirectory: dir,
    });
    const missingFileRun = await captureStdout(() =>
      runHeadlessCommand(missingFileRuntime, 'submit', {
        run: async () => ({ exitCode: 0, response: 'unexpected', stopReason: 'completed' }),
        write: (result, fmt, out) => writeNativeHeadlessResult(result, fmt, out, false, () => {}),
      }),
    );
    expect(missingFileRun.result).toBe(2);
    expect(JSON.parse(missingFileRun.stdout.trim())).toMatchObject({
      ok: false,
      stopReason: 'invalid-input',
    });

    // 3. Missing / blank prompt on submit and replacement prompt on recovery -> exit 2 / invalid-input
    const missingPrompt = await executeNativeHeadless({
      mode: 'submit',
      prompt: '   ',
      resolveHost: () => ({ reason: 'no host needed for input validation' }),
      signal: new AbortController().signal,
      runTurn: async () => ({ exitCode: 0, response: 'unexpected', stopReason: 'completed' }),
    });
    expect(missingPrompt.exitCode).toBe(2);
    expect(missingPrompt.stopReason).toBe('invalid-input');

    const replacementOnRecovery = await executeNativeHeadless({
      mode: 'status',
      prompt: 'do not replace',
      resolveHost: () => ({ reason: 'no host needed for input validation' }),
      signal: new AbortController().signal,
      runTurn: async () => ({ exitCode: 0, response: 'unexpected', stopReason: 'completed' }),
    });
    expect(replacementOnRecovery.exitCode).toBe(2);
    expect(replacementOnRecovery.stopReason).toBe('invalid-input');
  });

  test('unsettled turn without a settling event exits 3 with stopReason turn-unsettled', async () => {
    const bus = new RuntimeEventBus();
    const ctx = makeTurnContext({
      bus,
      handleUserInput: async () => {
        // Streamed a partial chunk, then returned without TURN_COMPLETED / TURN_ERROR / TURN_CANCEL / PREFLIGHT_FAIL.
        emitTurnEvent(bus, { type: 'STREAM_DELTA', turnId: 'turn-unsettled', content: 'partial', accumulated: 'partial' });
        await Promise.resolve();
      },
    });
    const runtime = makeCommandRuntime({ outputFormat: 'json', prompt: 'drop connection' });
    const run = await captureStdout(() =>
      runHeadlessCommand(runtime, 'submit', {
        run: (prompt, _mode, signal) => executeHeadlessTurn(ctx, prompt ?? '', signal, 'json'),
        write: (result, fmt, out) => writeNativeHeadlessResult(result, fmt, out, false, () => {}),
      }),
    );
    expect(run.result).toBe(3);
    expect(JSON.parse(run.stdout.trim())).toMatchObject({
      schemaVersion: HEADLESS_SCHEMA_VERSION,
      ok: false,
      stopReason: 'turn-unsettled',
      sessionId: 'sess-headless-310',
    });
  });
});
