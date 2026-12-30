import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInitialClientState, type ClientRuntimeState, type GoodVibesClient } from '@goodvibes/client-runtime';
import type { EventEnvelope, SessionRecord } from '@goodvibes/contracts';
import { createLiveSshPolicyEvaluator, runCli, validatePolicyLists } from './cli.ts';
import { buildSlashCommandMap, createBuiltinSlashCommands } from './commands.ts';
import {
  NativeConversationIntakeJournal,
  NativeIntakeJournalError,
  validateIntakeBinding,
} from './intake-journal.ts';
import { followEvent } from './test-live-state.ts';
import { stripAllAnsi } from './tui/ansi-sanitize.ts';
import { runFullScreenTuiSession, type FullScreenTuiController } from './tui/session-loop.ts';
import { resolveTuiTheme } from './tui/themes.ts';
import { WorkTreeFocusController, type PaintedWorkTreeBlock } from './tui/work-tree.ts';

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

function makeFakeSession(id: string, title = 'R9 Session'): SessionRecord {
  return {
    id,
    projectId: 'proj-r9',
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
): {
  readonly client: GoodVibesClient;
  readonly emitEvent: (env: EventEnvelope) => void;
} {
  let state: ClientRuntimeState = { ...initialState };
  const eventListeners = new Set<(env: EventEnvelope) => void>();
  const stateListeners = new Set<(st: ClientRuntimeState) => void>();

  const client = {
    getState: () => state,
    serviceNow: () => Date.now(),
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

async function flushMicrotasks(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

describe('intake journal and worktree', () => {
  test('#1: NativeConversationIntakeJournal validates regular file and per-record structure; corrupt records return invalid/cancel and exit 2 cleanly on --intake-retry/--intake-resume', async () => {
    const dir = makeTmpDir('gv-r9-intake-');
    const wsDir = makeTmpDir('gv-r9-intake-ws-');
    const journalPath = join(dir, 'headless-intake-journal.json');
    const journal = new NativeConversationIntakeJournal(journalPath);
    const binding = validateIntakeBinding({
      endpoint: 'http://127.0.0.1:4878',
      projectId: wsDir.split('/').pop() || 'workspace',
      workspace: wsDir,
      principalId: process.env['USER']?.trim() || process.env['USERNAME']?.trim() || 'owner',
    });

    // 1. Non-regular file (directory) at journal path -> inspectStatus returns invalid/cancel, get throws mismatch
    const dirJournalPath = join(dir, 'not-a-regular-file');
    mkdirSync(dirJournalPath, { recursive: true });
    const dirJournal = new NativeConversationIntakeJournal(dirJournalPath);
    expect(() => dirJournal.get(binding)).toThrow(NativeIntakeJournalError);
    try {
      dirJournal.get(binding);
    } catch (err) {
      expect(err).toBeInstanceOf(NativeIntakeJournalError);
      expect((err as NativeIntakeJournalError).code).toBe('mismatch');
    }
    const dirReport = dirJournal.inspectStatus(binding);
    expect(dirReport.status).toBe('invalid');
    expect(dirReport.nextStep).toBe('cancel');

    // 2. Corrupt records covering missing command, non-string command.text, invalid state, non-object, invalid binding, bad sessionId/turnId, mutually exclusive dispatch+execution/hosted
    const corruptCases: ReadonlyArray<{ readonly label: string; readonly record: unknown; readonly verifyCli?: boolean }> = [
      {
        label: 'missing command',
        record: { binding, state: 'captured', updatedAt: new Date().toISOString() },
        verifyCli: true,
      },
      {
        label: 'non-string command.text',
        record: {
          binding,
          command: { requestId: 'req-1', inputId: 'in-1', text: 42 },
          state: 'captured',
          updatedAt: new Date().toISOString(),
        },
        verifyCli: true,
      },
      {
        label: 'invalid state',
        record: {
          binding,
          command: { requestId: 'req-2', inputId: 'in-2', text: 'hello' },
          state: 'bogus-state',
          updatedAt: new Date().toISOString(),
        },
        verifyCli: true,
      },
      {
        label: 'null record element',
        record: null,
      },
      {
        label: 'array record element',
        record: ['bad'],
      },
      {
        label: 'invalid binding protocol',
        record: {
          binding: { ...binding, endpoint: 'ftp://127.0.0.1:4878' },
          command: { requestId: 'req-3', inputId: 'in-3', text: 'hello' },
          state: 'captured',
          updatedAt: new Date().toISOString(),
        },
      },
      {
        label: 'non-string sessionId',
        record: {
          binding,
          command: { requestId: 'req-4', inputId: 'in-4', text: 'hello' },
          state: 'processing',
          sessionId: 999,
          updatedAt: new Date().toISOString(),
        },
      },
      {
        label: 'non-string turnId',
        record: {
          binding,
          command: { requestId: 'req-5', inputId: 'in-5', text: 'hello' },
          state: 'turn',
          turnId: { bad: true },
          updatedAt: new Date().toISOString(),
        },
      },
      {
        label: 'mutually exclusive dispatch and execution',
        record: {
          binding,
          command: { requestId: 'req-6', inputId: 'in-6', text: 'hello' },
          state: 'processing',
          dispatch: { sourceRevision: 1 },
          execution: { sourceRevision: 1, target: 'local' },
          updatedAt: new Date().toISOString(),
        },
      },
      {
        label: 'mutually exclusive dispatch and hosted delivery',
        record: {
          binding,
          command: { requestId: 'req-7', inputId: 'in-7', text: 'hello' },
          state: 'processing',
          dispatch: { sourceRevision: 1 },
          delivery: 'hosted',
          updatedAt: new Date().toISOString(),
        },
      },
    ];

    for (const tc of corruptCases) {
      writeFileSync(journalPath, JSON.stringify({ version: 1, records: [tc.record] }), 'utf8');

      const report = journal.inspectStatus(binding);
      expect(report.status, tc.label).toBe('invalid');
      expect(report.nextStep, tc.label).toBe('cancel');

      let caught: unknown;
      try {
        journal.get(binding);
      } catch (err) {
        caught = err;
      }
      expect(caught, tc.label).toBeInstanceOf(NativeIntakeJournalError);
      expect((caught as NativeIntakeJournalError).code, tc.label).toBe('mismatch');

      if (tc.verifyCli) {
        for (const flag of ['--intake-retry', '--intake-resume'] as const) {
          let stdoutBuf = '';
          let stderrBuf = '';
          const code = await runCli({
            argv: ['run', flag, '--standalone', '--output=json'],
            cwd: wsDir,
            stdout: (s) => { stdoutBuf += s; },
            stderr: (s) => { stderrBuf += s; },
            standaloneDaemonOptions: { dataDir: dir, dbPath: ':memory:', writeDiscoveryFile: false },
          });
          expect(code, `${tc.label} (${flag})`).toBe(2);
          const payload = JSON.parse(stdoutBuf || stderrBuf) as { stopReason?: string };
          expect(payload.stopReason, `${tc.label} (${flag})`).toBe('usage_error');
        }
      }
    }
  });

  test('#2: Work Tree focus and selection clear on session switch and /clear, and empty Work Tree never traps Up/Down arrows', async () => {
    // 1. Unit check on WorkTreeFocusController when blocks become empty
    const wtFocus = new WorkTreeFocusController();
    const sampleBlocks: PaintedWorkTreeBlock[] = [
      {
        id: 'bead-1',
        kind: 'bead',
        startRow: 0,
        endRow: 1,
        rawContent: 'echo hello',
      },
    ];
    expect(wtFocus.enterFocus(sampleBlocks)).toBe(true);
    expect(wtFocus.isFocused()).toBe(true);
    expect(wtFocus.handleKey({ name: 'up' }, [])).toEqual({ handled: false, passThrough: true });
    expect(wtFocus.isFocused()).toBe(false);

    expect(wtFocus.enterFocus(sampleBlocks)).toBe(true);
    expect(wtFocus.handleKey({ name: 'down' }, [])).toEqual({ handled: false, passThrough: true });
    expect(wtFocus.isFocused()).toBe(false);

    expect(wtFocus.enterFocus(sampleBlocks)).toBe(true);
    expect(wtFocus.handleKey({ name: 'escape' }, [])).toEqual({ handled: true });
    expect(wtFocus.isFocused()).toBe(false);

    // 2. End-to-end TUI session-loop: Alt+Up focuses Work Tree -> Ctrl+K switches session -> Up recalls composer history;
    //    and Alt+Up focuses Work Tree -> Ctrl+K runs /clear -> Up recalls composer history.
    const dataDir = makeTmpDir('gv-r9-tui-data-');
    const cwd = makeTmpDir('gv-r9-tui-cwd-');
    const sess1 = makeFakeSession('sess-r9-1', 'Alpha Session');
    const sess2 = makeFakeSession('sess-r9-2', 'Beta Empty Session');
    const initialState: ClientRuntimeState = {
      ...createInitialClientState(),
      sessions: [sess1, sess2],
      messagesBySession: { [sess1.id]: [], [sess2.id]: [] },
    };
    const harness = makeHarnessClient(initialState);
    const commands = createBuiltinSlashCommands();
    const slashMap = buildSlashCommandMap(commands);

    let ctrl: FullScreenTuiController | undefined;
    let resolveReady!: () => void;
    const readyPromise = new Promise<void>((r) => { resolveReady = r; });
    const openedFiles: string[] = [];
    let canOpenFiles = true;

    const loopPromise = runFullScreenTuiSession({
      client: harness.client,
      cwd,
      dataDir,
      openFile: (path) => {
        if (canOpenFiles) openedFiles.push(path);
        return canOpenFiles;
      },
      cliVersion: '4.0.0-test',
      initialSession: sess1,
      initialAgentPaneOpen: false,
      initialThemeId: 'goodvibes-dark',
      initialModeOverride: undefined,
      noColor: true,
      quiet: true,
      verbose: false,
      toolCount: 1,
      initialHistory: ['recalled composer history prompt'],
      commands,
      slashMap,
      getEffectiveTheme: (tid) => resolveTuiTheme(tid, { NO_COLOR: '1' }),
      executeLine: async (line, io) => {
        if (line.trim() === '/clear') {
          io.clearTranscript();
        }
      },
      writeStdout: () => {},
      getSize: () => ({ cols: 100, rows: 30 }),
      subscribeStdin: () => () => {},
      paletteProbeTimeoutMs: 5,
      onReadyController: (c) => {
        ctrl = c;
        resolveReady();
      },
    });

    await readyPromise;

    const emitToolWorkTree = (sessionId: string, seqBase: number): void => {
      harness.emitEvent({
        seq: seqBase,
        eventId: `ev-${seqBase}`,
        ts: Date.now(),
        sessionId,
        event: {
          type: 'turn.tool_call',
          sessionId,
          turnId: `turn-${seqBase}`,
          tool: {
            callId: `call-${seqBase}`,
            toolName: 'exec',
            label: 'echo ok',
            status: 'running',
            startedAt: Date.now(),
          },
        },
      });
      harness.emitEvent({
        seq: seqBase + 1,
        eventId: `ev-${seqBase + 1}`,
        ts: Date.now(),
        sessionId,
        event: {
          type: 'turn.tool_result',
          sessionId,
          turnId: `turn-${seqBase}`,
          callId: `call-${seqBase}`,
          status: 'done',
          detail: 'ok',
          finishedAt: Date.now() + 5,
        },
      });
    };

    const renderedScreen = (): string => {
      const frame = ctrl!.getLastFrame();
      expect(frame).not.toBeNull();
      return stripAllAnsi(frame!.rows.join('\n'));
    };

    // (A) Focus Work Tree on sess1 via Alt+Up, switch to empty sess2 via Ctrl+K -> Up passes through to composer history
    emitToolWorkTree(sess1.id, 1);
    await flushMicrotasks();

    // A click selects the row, a second one opens it, and Esc lets go of it
    const toolRow = (): string => renderedScreen().split('\n').find((l) => l.includes('echo ok')) ?? '';
    const clickToolRow = async (): Promise<void> => {
      const at = renderedScreen().split('\n').findIndex((l) => l.includes('echo ok')) + 1;
      ctrl!.feedInput(`\x1b[<0;20;${at}M\x1b[<0;20;${at}m`);
      await flushMicrotasks();
    };
    expect(toolRow()).toContain('▸ Ran echo ok');
    await clickToolRow();
    expect(toolRow()).toMatch(/┃.*▸ Ran echo ok .*⏎ {2}open/);
    await clickToolRow();
    expect(toolRow()).toMatch(/┃.*▾ Ran echo ok .*⏎ {2}close/);
    ctrl!.feedInput('\x1b[27u');
    await flushMicrotasks();
    expect(toolRow()).not.toContain('┃');

    ctrl!.feedInput('\x1b[1;3A'); // Alt+Up enters Work Tree focus
    await flushMicrotasks();
    expect(renderedScreen()).toContain('Row selected');

    ctrl!.feedInput('\x0b'); // Ctrl+K opens Command Palette
    await flushMicrotasks();
    ctrl!.feedInput('Chats');
    ctrl!.feedInput('\r'); // open session picker
    await flushMicrotasks();
    ctrl!.feedInput('Beta Empty');
    ctrl!.feedInput('\r'); // switch to sess2
    await flushMicrotasks();
    expect(renderedScreen()).toContain('Switched to "Beta Empty Session"');

    // Press Up arrow: must NOT be trapped by Work Tree; must recall composer history!
    ctrl!.feedInput('\x1b[A');
    await flushMicrotasks();
    expect(renderedScreen()).toContain('recalled composer history prompt');

    // Clear composer line (Ctrl+U) before testing /clear
    ctrl!.feedInput('\x15');
    await flushMicrotasks();
    expect(renderedScreen()).not.toContain('recalled composer history prompt');

    // (B) Focus Work Tree on sess2 via Alt+Up, run /clear via Ctrl+K -> Up passes through to composer history
    emitToolWorkTree(sess2.id, 10);
    await flushMicrotasks();

    ctrl!.feedInput('\x1b[1;3A'); // Alt+Up enters Work Tree focus
    await flushMicrotasks();
    expect(renderedScreen()).toContain('Row selected');

    ctrl!.feedInput('\x0b'); // Ctrl+K opens Command Palette
    await flushMicrotasks();
    ctrl!.feedInput('/clear');
    ctrl!.feedInput('\r'); // execute /clear -> ioHooks.clearTranscript()
    await flushMicrotasks();

    // Verify Up arrow immediately recalls composer history without being trapped
    ctrl!.feedInput('\x1b[A');
    await flushMicrotasks();
    expect(renderedScreen()).toContain('recalled composer history prompt');
    ctrl!.feedInput('\x15');

    // (C) A table with columns left out has a link to all of it: a click opens its file, and where
    //     no file can be opened, Enter on the selected link shows it here
    const cells = (name: string): string => `| ${Array.from({ length: 12 }, (_, i) => `${name} number ${i + 1}`).join(' | ')} |`;
    const table = [cells('Column'), `|${'---|'.repeat(12)}`, cells('Value')].join('\n');
    harness.emitEvent({
      seq: 20,
      eventId: 'ev-20',
      ts: Date.now(),
      sessionId: sess2.id,
      event: { type: 'turn.completed', sessionId: sess2.id, turnId: 'turn-20', assistantMessageId: 'm-20', content: `Here:\n\n${table}` },
    });
    await flushMicrotasks();
    const linkRow = (): string => renderedScreen().split('\n').find((l) => l.includes('Open full table')) ?? '';
    expect(linkRow()).toMatch(/^ {3}\d more columns · Open full table/);
    const at = renderedScreen().split('\n').indexOf(linkRow()) + 1;
    const col = linkRow().indexOf('full') + 1;
    ctrl!.feedInput(`\x1b[<0;${col};${at}M\x1b[<0;${col};${at}m`);
    await flushMicrotasks();
    expect(openedFiles).toHaveLength(1);
    expect(readFileSync(openedFiles[0]!, 'utf8')).toBe(`${table}\n`);

    canOpenFiles = false;
    ctrl!.feedInput('\x1b[1;3A');
    await flushMicrotasks();
    expect(linkRow()).toMatch(/^┃.*Open full table +⏎ {2}open +y {2}copy whole table/);
    ctrl!.feedInput('\r');
    await flushMicrotasks();
    expect(renderedScreen()).toContain('Column number 12: Value number 12');

    ctrl!.exit();
    await loopPromise;
  });

  test('#3: createLiveSshPolicyEvaluator shares validatePolicyLists parity and fails CLOSED on corrupt rule scope or whitespace toolName', async () => {
    const dir = makeTmpDir('gv-r9-policy-');

    const malformedRulePayloads: ReadonlyArray<{ readonly label: string; readonly rules: unknown; readonly neverRun?: unknown }> = [
      {
        label: 'corrupt rule scope',
        rules: [{ id: 'r1', toolName: 'exec', action: 'deny', scope: 'corrupt' }],
      },
      {
        label: 'whitespace-only toolName',
        rules: [{ id: 'r2', toolName: '   ', action: 'deny', scope: 'always' }],
      },
      {
        label: 'array rule item',
        rules: [['bad']],
      },
      {
        label: 'non-string neverRun id',
        neverRun: [{ id: 123, pattern: 'rm -rf', label: 'bad id' }],
        rules: [],
      },
      {
        label: 'non-string neverRun label',
        neverRun: [{ id: 'nr1', pattern: 'rm -rf', label: { bad: true } }],
        rules: [],
      },
      {
        label: 'array neverRun item',
        neverRun: [['rm -rf']],
        rules: [],
      },
    ];

    for (const tc of malformedRulePayloads) {
      expect(() => validatePolicyLists(tc.neverRun ?? [], tc.rules), tc.label).toThrow();

      const evaluator = createLiveSshPolicyEvaluator({
        call: async (method: string) => {
          if (method === 'permissions.neverRun.list') {
            return { patterns: tc.neverRun ?? [] } as never;
          }
          if (method === 'permissions.rules.list') {
            return { rules: tc.rules } as never;
          }
          return {} as never;
        },
      });

      const decision = await evaluator({
        sessionId: 'sess-r9-ssh',
        toolName: 'ssh.exec',
        riskClass: 'exec',
        summary: 'SSH remote exec',
        workspaceRoot: dir,
        mode: 'just-vibes',
        command: 'echo hi',
      });

      expect(decision, tc.label).toMatchObject({
        action: 'deny',
        reason: 'Failed to refresh SSH policy state',
      });
    }
  });
});
