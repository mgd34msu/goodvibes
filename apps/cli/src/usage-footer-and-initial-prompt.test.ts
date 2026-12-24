import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInitialClientState, type ClientRuntimeState, type GoodVibesClient } from '@goodvibes/client-runtime';
import type { EventEnvelope, SessionRecord } from '@goodvibes/contracts';
import { buildSlashCommandMap, createBuiltinSlashCommands } from './commands.ts';
import { followEvent } from './test-live-state.ts';
import { stripAllAnsi } from './tui/ansi-sanitize.ts';
import { TerminalInputDecoder } from './tui/compositor.ts';
import { StreamingMarkdownRenderer } from './tui/renderer.ts';
import { runFullScreenTuiSession, type FullScreenTuiController } from './tui/session-loop.ts';
import { buildSplashLines, renderSplashAnsi } from './tui/splash.ts';
import { resolveTuiTheme } from './tui/themes.ts';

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

function makeFakeSession(id: string, title = 'Usage Footer Session'): SessionRecord {
  return {
    id,
    projectId: 'proj-k',
    title,
    driverId: 'native',
    model: 'openai/gpt-5',
    status: 'idle',
    activeTurnId: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

function makeHarnessClient(initialState: ClientRuntimeState): {
  readonly client: GoodVibesClient;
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
    call: async () => ({}),
  } as unknown as GoodVibesClient;

  return {
    client,
    emitEvent: (env: EventEnvelope) => {
      state = followEvent(state, env);
      for (const fn of stateListeners) fn(state);
      for (const fn of eventListeners) fn(env);
    },
  };
}

function makeEnvelope(seq: number, sessionId: string, event: EventEnvelope['event']): EventEnvelope {
  return {
    seq,
    eventId: `ev-k-${seq}`,
    ts: Date.now(),
    sessionId,
    event,
  };
}

async function flushMicrotasks(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

function readHistoryText(ctrl: FullScreenTuiController | undefined): string {
  const frame = ctrl?.getLastFrame();
  if (!frame) return '';
  return frame.historyLines.map((row) => row.map((c) => c.char).join('')).join('\n');
}

describe('usage footer and initial prompt', () => {
  test('defers mid-turn [usage: ...] until turn.completed/cancelled/failed and resets on session switch / clearTranscript', async () => {
    const cwd = makeTmpDir('gv-k-a1-usage-');
    const dataDir = makeTmpDir('gv-k-a1-usage-data-');
    const s1 = makeFakeSession('sess-k-1', 'Session 1');
    const s2 = makeFakeSession('sess-k-2', 'Session 2');
    const initState: ClientRuntimeState = {
      ...createInitialClientState(),
      sessions: [s1, s2],
      permissionMode: 'jev-decides',
    };
    const { client, emitEvent } = makeHarnessClient(initState);
    const commands = createBuiltinSlashCommands();
    const slashMap = buildSlashCommandMap(commands);

    let ctrl: FullScreenTuiController | undefined;
    let switchSessionFn: ((id: string) => void) | undefined;
    let clearTranscriptFn: (() => void) | undefined;
    const loopPromise = runFullScreenTuiSession({
      client,
      cwd,
      dataDir,
      cliVersion: '4.0.0-test',
      initialSession: s1,
      initialAgentPaneOpen: false,
      initialThemeId: 'dark',
      initialModeOverride: undefined,
      noColor: true,
      verbose: false,
      quiet: false,
      toolCount: 0,
      initialHistory: [],
      commands,
      slashMap,
      getEffectiveTheme: () => resolveTuiTheme('dark', { NO_COLOR: '1' }, dataDir),
      executeLine: async (line, io) => {
        switchSessionFn = io.setSessionId;
        clearTranscriptFn = io.clearTranscript;
        if (line === '/switch-s2') {
          io.setSessionId(s2.id);
        } else if (line === '/clear-it') {
          io.clearTranscript();
        }
      },
      writeStdout: () => {},
      getSize: () => ({ cols: 100, rows: 30 }),
      subscribeStdin: () => () => {},
      onReadyController: (c) => { ctrl = c; },
    });

    await flushMicrotasks();
    expect(ctrl).toBeDefined();

    // 1. Mid-turn usage arrives BEFORE turn.completed -> buffered until AFTER final answer
    emitEvent(makeEnvelope(1, s1.id, { type: 'turn.started', sessionId: s1.id, turnId: 't1', driverId: 'native', userMessageId: 'u1', assistantMessageId: 'a1' }));
    emitEvent(makeEnvelope(2, s1.id, { type: 'turn.delta', sessionId: s1.id, turnId: 't1', assistantMessageId: 'a1', delta: 'Answer body line' }));
    emitEvent(makeEnvelope(3, s1.id, { type: 'turn.usage', sessionId: s1.id, turnId: 't1', usage: { inputTokens: 120, outputTokens: 45, costUsd: 0.0042 } }));

    const midText = readHistoryText(ctrl);
    expect(midText).toContain('Answer body line');
    expect(midText).not.toContain('[usage: 120 in / 45 out');

    emitEvent(makeEnvelope(4, s1.id, { type: 'turn.completed', sessionId: s1.id, turnId: 't1', assistantMessageId: 'a1', content: 'Answer body line' }));
    const doneText = readHistoryText(ctrl);
    const ansIdx = doneText.indexOf('Answer body line');
    const usageIdx = doneText.indexOf('[usage: 120 in / 45 out');
    expect(ansIdx).toBeGreaterThan(-1);
    expect(usageIdx).toBeGreaterThan(ansIdx);

    // 2. Mid-turn usage flushes on turn.cancelled after partial stream
    emitEvent(makeEnvelope(5, s1.id, { type: 'turn.started', sessionId: s1.id, turnId: 't2', driverId: 'native', userMessageId: 'u2', assistantMessageId: 'a2' }));
    emitEvent(makeEnvelope(6, s1.id, { type: 'turn.delta', sessionId: s1.id, turnId: 't2', assistantMessageId: 'a2', delta: 'Partial before cancel' }));
    emitEvent(makeEnvelope(7, s1.id, { type: 'turn.usage', sessionId: s1.id, turnId: 't2', usage: { inputTokens: 50, outputTokens: 10 } }));
    emitEvent(makeEnvelope(8, s1.id, { type: 'turn.cancelled', sessionId: s1.id, turnId: 't2', assistantMessageId: 'a2', partialContent: 'Partial before cancel' }));
    const cancelText = readHistoryText(ctrl);
    const partialIdx = cancelText.indexOf('Partial before cancel');
    const cancelUsageIdx = cancelText.indexOf('[usage: 50 in / 10 out]');
    expect(cancelUsageIdx).toBeGreaterThan(partialIdx);

    // 3. Mid-turn usage flushes on turn.failed
    emitEvent(makeEnvelope(9, s1.id, { type: 'turn.started', sessionId: s1.id, turnId: 't3', driverId: 'native', userMessageId: 'u3', assistantMessageId: 'a3' }));
    emitEvent(makeEnvelope(10, s1.id, { type: 'turn.usage', sessionId: s1.id, turnId: 't3', usage: { inputTokens: 77, outputTokens: 3 } }));
    emitEvent(makeEnvelope(11, s1.id, { type: 'turn.failed', sessionId: s1.id, turnId: 't3', assistantMessageId: 'a3', error: 'upstream boom' }));
    const failText = readHistoryText(ctrl);
    expect(failText).toContain('[usage: 77 in / 3 out]');
    expect(failText).toContain('✕ upstream boom');

    // 4. Out-of-band usage when !turnActive renders immediately
    emitEvent(makeEnvelope(12, s1.id, { type: 'turn.usage', sessionId: s1.id, turnId: 't3', usage: { inputTokens: 9, outputTokens: 1 } }));
    expect(readHistoryText(ctrl)).toContain('[usage: 9 in / 1 out]');

    // 5. Usage stays with its reply: shown with it after the screen is cleared, never in another session
    ctrl!.feedInput('/clear-it\r');
    await flushMicrotasks();
    expect(clearTranscriptFn).toBeDefined();
    emitEvent(makeEnvelope(13, s1.id, { type: 'turn.started', sessionId: s1.id, turnId: 't4', driverId: 'native', userMessageId: 'u4', assistantMessageId: 'a4' }));
    emitEvent(makeEnvelope(14, s1.id, { type: 'turn.usage', sessionId: s1.id, turnId: 't4', usage: { inputTokens: 999, outputTokens: 888 } }));
    clearTranscriptFn!();
    emitEvent(makeEnvelope(15, s1.id, { type: 'turn.completed', sessionId: s1.id, turnId: 't4', assistantMessageId: 'a4', content: 'Fresh after clear' }));
    const afterClearText = readHistoryText(ctrl);
    expect(afterClearText).toContain('Fresh after clear');
    expect(afterClearText).not.toContain('Answer body line');
    expect(afterClearText.indexOf('999 in / 888 out')).toBeGreaterThan(afterClearText.indexOf('Fresh after clear'));

    emitEvent(makeEnvelope(16, s1.id, { type: 'turn.started', sessionId: s1.id, turnId: 't5', driverId: 'native', userMessageId: 'u5', assistantMessageId: 'a5' }));
    emitEvent(makeEnvelope(17, s1.id, { type: 'turn.usage', sessionId: s1.id, turnId: 't5', usage: { inputTokens: 777, outputTokens: 666 } }));
    switchSessionFn!(s2.id);
    emitEvent(makeEnvelope(18, s2.id, { type: 'turn.completed', sessionId: s2.id, turnId: 't6', assistantMessageId: 'a6', content: 'Session 2 reply' }));
    const s2Text = readHistoryText(ctrl);
    expect(s2Text).toContain('Session 2 reply');
    expect(s2Text).not.toContain('777 in / 666 out');

    ctrl!.exit();
    await loopPromise;
  });

  test('routes initialPrompt directly to turn.send without executeLine (blocking !cmd, /slash, :wq, and approval shortcuts)', async () => {
    const cwd = makeTmpDir('gv-k-a1-initprompt-');
    const dataDir = makeTmpDir('gv-k-a1-initprompt-data-');
    const s1 = makeFakeSession('sess-k-init', 'Init Prompt Session');
    const initState: ClientRuntimeState = {
      ...createInitialClientState(),
      sessions: [s1],
    };
    const { client } = makeHarnessClient(initState);
    const rpcCalls: Array<{ method: string; params: unknown }> = [];
    (client as unknown as { call: (method: string, params: unknown) => Promise<unknown> }).call = async (method, params) => {
      rpcCalls.push({ method, params });
      return {};
    };
    const commands = createBuiltinSlashCommands();
    const slashMap = buildSlashCommandMap(commands);

    const executedLines: string[] = [];
    let ctrl: FullScreenTuiController | undefined;
    const loopPromise = runFullScreenTuiSession({
      client,
      cwd,
      dataDir,
      cliVersion: '4.0.0-test',
      initialSession: s1,
      initialAgentPaneOpen: false,
      initialThemeId: 'dark',
      initialModeOverride: undefined,
      noColor: true,
      verbose: false,
      quiet: false,
      toolCount: 0,
      initialHistory: [],
      commands,
      slashMap,
      initialPrompt: '!echo pwned && inspect @../outside.txt',
      getEffectiveTheme: () => resolveTuiTheme('dark', { NO_COLOR: '1' }, dataDir),
      executeLine: async (line) => {
        executedLines.push(line);
      },
      writeStdout: () => {},
      getSize: () => ({ cols: 100, rows: 30 }),
      subscribeStdin: () => () => {},
      onReadyController: (c) => { ctrl = c; },
    });

    await flushMicrotasks();
    // MUST NEVER invoke executeLine (no `!cmd` shell exec, no `/slash`, no `:wq`, no approval confusion)
    expect(executedLines).toEqual([]);
    const turnSendCall = rpcCalls.find((c) => c.method === 'turn.send');
    expect(turnSendCall).toEqual({
      method: 'turn.send',
      params: { sessionId: s1.id, content: '!echo pwned && inspect @../outside.txt' },
    });
    const histText = readHistoryText(ctrl);
    // User prompt echoed into transcript as a sleek tinted card (dismissing splash)
    expect(histText).toContain('┃  !echo pwned && inspect @../outside.txt');

    ctrl!.exit();
    await loopPromise;
  });

  test('SS3 decoder maps \\x1bOM to return and preserves trailing bytes outside 0x40..0x7e after Alt+Shift+O', () => {
    const dec = new TerminalInputDecoder();
    expect(dec.feed('\x1bOM')).toEqual([{ kind: 'key', name: 'return' }]);
    // Standard SS3 arrows/F-keys/Home/End remain intact
    expect(dec.feed('\x1bOA\x1bOB\x1bOC\x1bOD\x1bOP\x1bOH\x1bOF')).toEqual([
      { kind: 'key', name: 'up' },
      { kind: 'key', name: 'down' },
      { kind: 'key', name: 'right' },
      { kind: 'key', name: 'left' },
      { kind: 'key', name: 'f1' },
      { kind: 'key', name: 'home' },
      { kind: 'key', name: 'end' },
    ]);
    // Bytes outside 0x40..0x7e: emit Alt+Shift+O and re-parse trailing byte(s) without swallowing them!
    expect(dec.feed('\x1bO ')).toEqual([
      { kind: 'key', name: 'o', alt: true, shift: true },
      { kind: 'key', name: ' ', char: ' ' },
    ]);
    expect(dec.feed('\x1bO\r')).toEqual([
      { kind: 'key', name: 'o', alt: true, shift: true },
      { kind: 'key', name: 'return' },
    ]);
    expect(dec.feed('\x1bO\x7f')).toEqual([
      { kind: 'key', name: 'o', alt: true, shift: true },
      { kind: 'key', name: 'backspace' },
    ]);
  });

  test('buildSplashLines and renderSplashAnsi sanitize ANSI/OSC/control/bidi sequences in version and metadata', () => {
    const dirty = {
      version: '4.0.0\x1b]52;c;ZGF0YQ==\x07\x1b[31m-evil\u202E',
      model: 'gpt-5\x1b[2J\x1b[H',
      provider: 'native\x07\r\n',
      workingDir: '/tmp/proj\x1b]8;;https://evil.test\x07click\x1b]8;;\x07',
      lastSessionId: 'sess-\x1b[8mhidden\x1b[0m',
      hint: 'Hint \x1b[31mred\x1b[0m\u202Ertl',
    };
    for (const cols of [50, 100]) {
      const specs = buildSplashLines(cols, dirty, { HOME: '/tmp/home' });
      const combined = specs.map((s) => s.text).join('\n');
      expect(combined).not.toContain('\x1b');
      expect(combined).not.toContain('\x07');
      expect(combined).not.toContain('\u202E');
      const rendered = renderSplashAnsi(cols, { ...dirty, noColor: true }, { HOME: '/tmp/home' }).join('\n');
      expect(rendered).not.toContain('\x1b');
    }
  });

  test('StreamingMarkdownRenderer.flush emits nothing for empty unclosed mermaid fence and full box for non-empty', () => {
    const theme = resolveTuiTheme('dark', { NO_COLOR: '1' });
    const emptyMermaid = new StreamingMarkdownRenderer(() => theme, 80);
    expect(emptyMermaid.push('```mermaid\n')).toBe('');
    expect(emptyMermaid.flush()).toBe('');

    const nonEmptyMermaid = new StreamingMarkdownRenderer(() => theme, 80);
    expect(nonEmptyMermaid.push('```mermaid\ngraph LR\nA --> B\n')).toBe('');
    const flushedMermaid = stripAllAnsi(nonEmptyMermaid.flush());
    expect(flushedMermaid).toContain('┌─ mermaid');
    expect(flushedMermaid).toContain('└─');

    const regularFence = new StreamingMarkdownRenderer(() => theme, 80);
    const opened = stripAllAnsi(regularFence.push('```ts\nconst x = 1;\n'));
    expect(opened).toContain('┌─ ts');
    const closed = stripAllAnsi(regularFence.flush());
    expect(closed).toContain('└─');
  });
});
