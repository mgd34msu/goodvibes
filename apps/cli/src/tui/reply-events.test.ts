import { describe, expect, setSystemTime, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInitialClientState, type ClientRuntimeState, type GoodVibesClient } from '@goodvibes/client-runtime';
import type { EventEnvelope, SessionRecord, WorkflowRunView, WorkflowStepView } from '@goodvibes/contracts';
import { buildSlashCommandMap, createBuiltinSlashCommands } from '../commands.ts';
import { followEvent } from '../test-live-state.ts';
import { runFullScreenTuiSession, type FullScreenTuiController } from './session-loop.ts';
import { resolveTuiTheme } from './themes.ts';

const T0 = 1_800_000_000_000;
const at = (seconds: number): number => T0 + seconds * 1000;

const session = (id: string, title: string, parentSessionId?: string): SessionRecord => ({
  id, projectId: 'p1', title, driverId: 'native', model: 'claude-opus-5-6', status: 'idle', activeTurnId: null, createdAt: T0, updatedAt: T0,
  ...(parentSessionId ? { parentSessionId } : {}),
});

/** A client whose state follows the events sent to it, and the app opened on it as often as asked. */
function scene(outputs: ReadonlyMap<string, string> = new Map()) {
  let state: ClientRuntimeState = {
    ...createInitialClientState(),
    connection: 'connected',
    sessions: [session('main', 'Release')],
    messagesBySession: { main: [] },
  };
  let seq = 0;
  const events = new Set<(env: EventEnvelope) => void>();
  const states = new Set<(st: ClientRuntimeState) => void>();
  const opened: string[] = [];
  type Send = (line: string, onSend: (content: string, messageId?: string) => void) => void;
  let send: Send = () => {};
  const client: Pick<GoodVibesClient, 'getState' | 'subscribeEvents' | 'subscribeState' | 'loadSessionDetail' | 'call'> = {
    getState: () => state,
    subscribeEvents: (fn: (env: EventEnvelope) => void) => { events.add(fn); return () => events.delete(fn); },
    subscribeState: (fn: (st: ClientRuntimeState) => void) => { states.add(fn); return () => states.delete(fn); },
    loadSessionDetail: async () => ({ session: session('main', 'Release'), messages: [], queued: [], checkpoints: [], cursor: 0 }),
    call: async <T>(method: string, params?: unknown) => (method === 'session.toolOutputs'
      ? { outputs: (params as { readonly callIds: readonly string[] }).callIds.map((callId) => ({ callId, text: outputs.get(callId) ?? '' })) }
      : {}) as T,
  };
  return {
    opened,
    sendWith(fn: Send): void { send = fn; },
    emit(seconds: number, sessionId: string, event: EventEnvelope['event']): void {
      seq += 1;
      const env: EventEnvelope = { seq, eventId: `e${seq}`, ts: at(seconds), sessionId, event };
      state = followEvent(state, env);
      for (const fn of states) fn(state);
      for (const fn of events) fn(env);
    },
    async open(use: (ctrl: FullScreenTuiController, rows: () => string[]) => Promise<void>): Promise<void> {
      const dir = mkdtempSync(join(tmpdir(), 'gv-reply-'));
      const commands = createBuiltinSlashCommands();
      let ctrl: FullScreenTuiController | undefined;
      const done = runFullScreenTuiSession({
        client: client as GoodVibesClient,
        cwd: dir, dataDir: dir, cliVersion: '4.0.0-test', initialSession: session('main', 'Release'), initialAgentPaneOpen: false,
        initialThemeId: 'goodvibes-dark', initialModeOverride: undefined, noColor: false, quiet: true, verbose: false, toolCount: 1,
        initialHistory: [], commands, slashMap: buildSlashCommandMap(commands), getEffectiveTheme: (id) => resolveTuiTheme(id, {}),
        executeLine: async (line, io) => send(line, io.onSend!), writeStdout: () => {}, getSize: () => ({ cols: 100, rows: 50 }), subscribeStdin: () => () => {},
        openFile: (path) => { opened.push(path); return true; },
        paletteProbeTimeoutMs: 1, onReadyController: (c) => { ctrl = c; },
      });
      try {
        await settled();
        await use(ctrl!, () => ctrl!.getLastFrame()!.historyLines.map((l) => l.map((c) => c.char).join('').trimEnd()));
      } finally {
        ctrl?.exit();
        await done;
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}

async function settled(): Promise<void> {
  for (let i = 0; i < 40; i += 1) await Promise.resolve();
}

type Scene = ReturnType<typeof scene>;

const start = (s: Scene, seconds: number, id: string): void => s.emit(seconds, id, {
  type: 'turn.started', sessionId: id, turnId: `t-${id}`, driverId: 'native', userMessageId: `u-${id}`, assistantMessageId: `a-${id}`,
});
const call = (
  s: Scene, from: number, to: number, id: string, callId: string, toolName: string, label: string,
  result: Partial<Extract<EventEnvelope['event'], { type: 'turn.tool_result' }>> = {},
): void => {
  s.emit(from, id, { type: 'turn.tool_call', sessionId: id, turnId: `t-${id}`, tool: { callId, toolName, label, status: 'running', startedAt: at(from) } });
  s.emit(to, id, { type: 'turn.tool_result', sessionId: id, turnId: `t-${id}`, callId, status: 'done', finishedAt: at(to), ...result });
};
const spend = (s: Scene, seconds: number, id: string, costUsd: number): void =>
  s.emit(seconds, id, { type: 'turn.usage', sessionId: id, turnId: `t-${id}`, usage: { inputTokens: 10, outputTokens: 1, costUsd } });
const end = (s: Scene, seconds: number, id: string, content: string): void =>
  s.emit(seconds, id, { type: 'turn.completed', sessionId: id, turnId: `t-${id}`, assistantMessageId: `a-${id}`, content });

describe('Replies drawn from their messages', () => {
  test('a workflow is drawn as its steps branch, with their results in columns, and looks the same when the session is opened again', async () => {
    const s = scene();
    let steps: WorkflowStepView[] = [
      ['build', 'install and build', []], ['tests', 'run the tests', ['build']], ['cover', 'upload the coverage', ['tests']],
      ['review', 'review the changes', ['build']], ['notes', 'write the notes', ['cover', 'review']], ['ask', 'approve the notes', ['notes']],
    ].map(([id, name, dependsOn]) => ({
      id: id as string, name: name as string, dependsOn: dependsOn as string[], kind: id === 'ask' ? 'approval' : 'prompt', status: 'pending', attempts: 0,
    }));
    const run = (seconds: number, id: string, step: Partial<WorkflowStepView>, about: Partial<WorkflowRunView> = {}): void => {
      steps = steps.map((x) => (x.id === id ? { ...x, ...step } : x));
      s.emit(seconds, 'main', {
        type: 'workflow.updated', sessionId: 'main', run: { runId: 'r1', name: 'prepare release', status: 'running', startedAt: at(1), steps, ...about },
      });
    };
    const begin = (seconds: number, id: string): void => {
      s.emit(seconds, id, { type: 'session.created', session: { ...session(id, id, 'main'), createdAt: at(seconds) } });
      start(s, seconds, id);
      run(seconds, id, { status: 'running', startedAt: at(seconds), sessionId: id });
    };
    let live: string[] = [];
    await s.open(async (_ctrl, rows) => {
      start(s, 0, 'main');
      s.emit(1, 'main', { type: 'turn.tool_call', sessionId: 'main', turnId: 't-main', tool: { callId: 'wf', toolName: 'workflows_run', label: 'prepare release', status: 'running', startedAt: at(1) } });
      begin(1, 'build');
      call(s, 2, 11, 'build', 'c1', 'exec', 'bun install', { detail: 'exit 0' });
      spend(s, 40, 'build', 0.02);
      end(s, 41, 'build', '');
      run(41, 'build', { status: 'done', finishedAt: at(41) });
      begin(42, 'tests');
      begin(42, 'review');
      s.emit(50, 'sec', { type: 'session.created', agent: true, session: { ...session('sec', 'security', 'review'), createdAt: at(50) } });
      start(s, 50, 'sec');
      // Two at once take as long as the longer one.
      for (const c of ['c2', 'c3']) call(s, 51, 53, 'sec', c, 'read', `Read ${c}.ts`, { output: { kind: 'code', lines: 600 } });

      const running = rows().join('\n');
      expect(running).toMatch(/╭─ +◆ claude-opus-5-6 +working +3/);
      expect(running).toMatch(/├─╮ +▾ prepare release +1 of 6 steps/);
      expect(running).toMatch(/○ +upload the coverage +after run the tests/);
      expect(running).toMatch(/○ │ │ │ +write the notes +after 2 steps/);
      expect(running).toMatch(/○ │ │ │ +approve the notes +will ask you/);

      spend(s, 60, 'sec', 0.05);
      end(s, 62, 'sec', '');
      end(s, 70, 'review', '');
      run(70, 'review', { status: 'done', finishedAt: at(70) });
      call(s, 43, 99, 'tests', 'c4', 'exec', 'bun test', { status: 'error', detail: 'exit 1', error: 'Exited with code 1' });
      s.emit(100, 'tests', { type: 'turn.failed', sessionId: 'tests', turnId: 't-tests', assistantMessageId: 'a-tests', error: 'Exited with code 1' });
      run(100, 'tests', { status: 'failed', error: 'Exited with code 1', finishedAt: at(100) });
      steps = steps.map((x) => (x.status === 'pending' ? { ...x, status: 'skipped', error: 'Upstream dependency failed' } : x));
      run(101, '', {}, { status: 'failed', finishedAt: at(101) });
      s.emit(101, 'main', { type: 'turn.tool_result', sessionId: 'main', turnId: 't-main', callId: 'wf', status: 'error', error: 'Workflow failed', finishedAt: at(101) });
      end(s, 110, 'main', 'The release stopped at the tests.');
      live = rows();
    });
    expect(live.join('\n').trimEnd()).toBe([
      '                                                          result            tools    cost     time',
      '   ╭─          ◆ claude-opus-5-6                          1 workflow failed     4   $0.07   1m 50s',
      '   ├─╮         ▾ prepare release                          ✕ 2 of 6 steps        4   $0.07   1m 40s',
      '   │ ├─╮         ▾ install and build                      ✓ done                1   $0.02      40s',
      '   │ │ ✓           ▸ Ran bun install                                                          9.0s',
      '   │ ├─╯',
      '   │ ├─╮         ▾ run the tests                          ✕ failed              1              58s',
      '   │ │ !             Ran bun test                         exit 1                               56s',
      '   │ │ ○             upload the coverage                  not run',
      '   │ │ │',
      '   │ ├─┼─╮       ▾ review the changes                     ✓ done                2   $0.05      28s',
      '   │ │ │ ├─╮       ▾ security                             ✓ done                2   $0.05      12s',
      '   │ │ │ │ ✓         ▸ Read 2 files                       1,200 lines                         2.0s',
      '   │ │ │ ├─╯',
      '   │ ├─┴─╯',
      '   │ ○             write the notes                        not run',
      '   │ ○             approve the notes                      not run',
      '   ├─╯',
      '   ╰─            The release stopped at the tests.',
    ].join('\n'));
    await s.open(async (_ctrl, rows) => { expect(rows()).toEqual(live); });
  });

  test('every message shows once, where the session has it, whether it was sent from here or from another device', async () => {
    const s = scene();
    const arrive = (seconds: number, id: string, content: string): void => {
      s.emit(seconds, 'main', {
        type: 'message.upserted',
        message: { id, sessionId: 'main', role: 'user', content, deliveryState: 'sent', createdAt: at(seconds), updatedAt: at(seconds) },
      });
      s.emit(seconds, 'main', { type: 'turn.started', sessionId: 'main', turnId: `t-${id}`, driverId: 'native', userMessageId: id, assistantMessageId: `a-${id}` });
    };
    const answer = (seconds: number, id: string, content: string): void =>
      s.emit(seconds, 'main', { type: 'turn.completed', sessionId: 'main', turnId: `t-${id}`, assistantMessageId: `a-${id}`, content });
    let live: string[] = [];
    await s.open(async (ctrl, rows) => {
      s.sendWith((line, onSend) => {
        onSend(line);
        // A hook may change what was typed, and the message comes before the call that sent it returns.
        if (line === 'Question one') arrive(1, 'u1', 'Question one, with care');
        onSend(line, { 'Question one': 'u1', 'Question three': 'u3' }[line] ?? 'dropped');
      });
      ctrl.feedInput('Question one\r');
      await settled();
      // Waits its turn behind one sent from a phone just before. Two Enters at the same time would be a paste.
      setSystemTime(Date.now() + 1000);
      ctrl.feedInput('Question three\r');
      await settled();
      setSystemTime(Date.now() + 1000);
      ctrl.feedInput('Question never sent\r');
      await settled();
      setSystemTime();
      expect(rows().filter((r) => r.includes('Question'))).toHaveLength(3);
      // It waits: from now on it stands among what is waiting to be sent, and not in the chat.
      s.emit(4, 'main', { type: 'queue.enqueued', item: { id: 'dropped', sessionId: 'main', content: 'Question never sent', position: 0, createdAt: 4 } });
      expect(rows().filter((r) => r.includes('Question'))).toHaveLength(2);
      answer(5, 'u1', 'Answer one');
      arrive(6, 'u2', 'Question two');
      answer(7, 'u2', 'Answer two');
      arrive(8, 'u3', 'Question three');
      answer(9, 'u3', 'Answer three');
      live = rows();
    });
    expect(live.flatMap((r) => /(?:Question|Answer) \w+/.exec(r) ?? [])).toEqual([
      'Question one', 'Answer one', 'Question two', 'Answer two', 'Question three', 'Answer three',
    ]);
    await s.open(async (ctrl, rows) => {
      expect(rows()).toEqual(live);
      // One that could not be sent goes back to where it was written.
      s.sendWith((line, onSend) => {
        onSend(line);
        throw new Error('the connection was lost');
      });
      ctrl.feedInput('Question four\r');
      await settled();
      expect(rows().filter((r) => /Question four|connection was lost/.test(r)).map((r) => r.trim())).toEqual(['Error: the connection was lost']);
      expect(ctrl.getLastFrame()!.rows.some((r) => r.includes('Question four'))).toBe(true);
    });
  });

  test('search opens what it finds in closed rows and finished agents, and links open with a click', async () => {
    const s = scene(new Map([['c1', Array.from({ length: 40 }, (_, i) => (i === 30 ? 'const needle = 1;' : `line ${i + 1}`)).join('\n')]]));
    await s.open(async (ctrl, rows) => {
      start(s, 0, 'main');
      s.emit(1, 'helper', { type: 'session.created', agent: true, session: { ...session('helper', 'helper', 'main'), createdAt: at(1) } });
      start(s, 1, 'helper');
      call(s, 2, 3, 'helper', 'c1', 'read', 'Read src/a.ts', { output: { kind: 'code', lines: 40 } });
      end(s, 4, 'helper', '');
      end(s, 5, 'main', 'See [the guide](https://example.com/guide).\n\n- [x] read it\n- [ ] change it');
      expect(rows().join('\n')).toMatch(/See the guide\.\n[^]*✓ read it\n[^]*○ change it/);

      const linkRow = rows().findIndex((r) => r.includes('the guide'));
      const frame = ctrl.getLastFrame()!;
      const y = frame.transcriptStartRow + linkRow - frame.scrollTop + (frame.transcriptHeight - Math.min(frame.transcriptHeight, frame.historyLines.length));
      const click = `${rows()[linkRow]!.indexOf('guide') + 1};${y + 1}`;
      ctrl.feedInput(`\x1b[<0;${click}M\x1b[<0;${click}m`);
      expect(s.opened).toEqual(['https://example.com/guide']);

      // The next question puts the finished agent away
      s.emit(10, 'main', {
        type: 'message.upserted',
        message: { id: 'u2', sessionId: 'main', role: 'user', content: 'And now?', deliveryState: 'sent', createdAt: at(10), updatedAt: at(10) },
      });
      expect(rows().join('\n')).toMatch(/▸ helper +✓ done/);
      expect(rows().join('\n')).not.toContain('src/a.ts');

      ctrl.feedInput('\x06needle');
      await settled();
      expect(ctrl.getLastFrame()!.rows.join('\n')).toContain('1/1');
      ctrl.feedInput('\r');
      await settled();
      expect(rows().join('\n')).toMatch(/▾ helper[^]*▾ Read src\/a\.ts[^]*31 +const needle = 1;/);
    });
  });
});
